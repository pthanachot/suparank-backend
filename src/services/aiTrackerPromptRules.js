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
const { aliasRule } = require('./aiTrackerBrandProfile');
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

// ─────────────────────────────────────────────────────────────────────────────
// Test report v3 (19 Dec 2026), H1: ONE prompt-level subject-only rule.
//
// "best Pipedrive alternatives" showed the banner "Pipedrive only appears as
// the subject of this question. It is left out of your visibility score.",
// but only Perplexity's answer was flagged (the per-answer rule reads each
// answer's own wording, so ChatGPT's "what you're missing in Pipedrive" and AI
// Overviews' "if you just liked Pipedrive's simplicity" counted as ranked
// mentions), and the prompt (53) still went into the monitor average (62).
//
// THE RULE (deterministic, read time, every engine alike): when the PROMPT
// names the tracked brand (domain label, host, or a brand alias) and every
// place it does so is a reference point of an alternatives-style question,
// every measured answer to that prompt is "only as the subject":
//   mentioned false, no rank, ownSubjectOnly true, subjectRule 'prompt'
//   (mentionedAsSubject true when the engine named the brand).
// So the per-engine labels ("Only as the subject"), the banner, the prompt
// score ("Not scored", promptNullReason 'subject') and the monitor score
// (averagePromptVisibility leaves the prompt out) all read the same flags.
// Reference phrases: the shared REFERENCE_BEFORE / REFERENCE_AFTER ("<brand>
// alternatives", "alternatives to <brand>", "competitors of <brand>",
// "instead of <brand>", "similar to <brand>", "switching from <brand>"),
// plus, for prompts only: "other than <brand>", "besides <brand>", "like
// <brand> but ...", and the Thai forms "แทน <brand>" (instead of),
// "ทางเลือก(อื่น)(ของ/แทน/สำหรับ) <brand>" (alternatives to), "คู่แข่ง(ของ)
// <brand>" (competitors of), "นอกจาก <brand>" (other than), "<brand>
// ทางเลือก/คู่แข่ง".
// NOT subject-only (they are branded prompts, see the dashboard's Unbranded
// figures, UX #3): comparisons ("Pipedrive vs HubSpot": the brand is one of
// the options an answer ranks), "what is Pipedrive", "Pipedrive pricing",
// "tools like Pipedrive" (no "but": a category query the setup suggests).
// A prompt that names the brand once as a reference and once as an option
// ("Pipedrive vs HubSpot or alternatives to Pipedrive") is not subject-only.
// ─────────────────────────────────────────────────────────────────────────────

const PROMPT_EXTRA_BEFORE = /(other\s+than|besides|apart\s+from)\s*["'“‘(*_]*\s*$/i;
const PROMPT_LIKE_BEFORE = /\blike\s*["'“‘(*_]*\s*$/i;
// Review fix (v3): "apps like Pipedrive, but cheaper" (a comma before "but")
// is the same question as "apps like Pipedrive but cheaper".
const PROMPT_BUT_AFTER = /^\s*["'”’)*_]*\s*(['’]s\s+\S+\s+)?[,;]?\s*but\b/i;
const THAI_REFERENCE_BEFORE = /(แทน|ทางเลือก(?:อื่น)?(?:ๆ)?(?:ของ|แทน|สำหรับ|นอกจาก)?|ตัวเลือก(?:อื่น)?(?:ของ|แทน)|คู่แข่ง(?:ของ)?|นอกจาก)\s*["'“‘(]*\s*$/u;
const THAI_REFERENCE_AFTER = /^\s*["'”’)]*\s*(?:มี)?(?:ทางเลือก|คู่แข่ง|ตัวเลือกอื่น)/u;

/** The spellings a prompt can name the brand by: the domain label, the host,
 *  and the brand aliases (contract 5, lane G; read defensively). */
function brandSpellings(domainOrLabel, aliases) {
  const out = [];
  const raw = typeof domainOrLabel === 'string' ? domainOrLabel.trim() : '';
  if (raw) {
    const host = raw.replace(/^(https?:\/\/)?(www\.)?/i, '').split('/')[0].toLowerCase();
    if (host.includes('.')) {
      out.push(host);
      const label = extractBrand(raw);
      if (label) out.push(String(label));
    } else {
      out.push(host);
    }
  }
  for (const a of Array.isArray(aliases) ? aliases : []) {
    // Lead (v3 review): an alias the brand profile never searches (too short,
    // aiTrackerBrandProfile.aliasRule) is no spelling of the brand here either.
    if (typeof a === 'string' && a.trim() && aliasRule(a).searchable) out.push(a.trim());
  }
  const seen = new Set();
  return out.filter((s) => {
    const key = s.toLowerCase().replace(/[\s-]/g, '');
    if (key.length < 3 || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const LATIN_WORD = /[A-Za-z0-9\u00C0-\u024F]/;
const ANY_WORD = /[\p{L}\p{N}]/u;

/** A regex source for one spelling: a host as written; a name letter by
 *  letter with an optional space or hyphen between ("Ace Quiz", "ace-quiz"). */
function spellingPattern(s) {
  const low = s.toLowerCase();
  if (low.includes('.') && !/\s/.test(low)) return escapeRe(low);
  // Review fix (v3): a name written as a web address ("pipedrive.com
  // alternatives") is one reference, also when only the label is known (the
  // shared normalizeScansInPlace hook, so the client report and the scan
  // email agree with the dashboard, which also has the host).
  return `${low.replace(/[\s-]+/g, '').split('').map(escapeRe).join('[\\s-]?')}(?:\\.[a-z]{2,24}){0,2}`;
}

/**
 * H1: true when `promptText` names one of `names` and every place it does so
 * is a reference point of an alternatives-style question (see THE RULE above).
 * Whole words only; a Latin name next to Thai letters is its own word (Thai
 * is written without spaces: "แทนPipedrive").
 */
function isSubjectOnlyPromptFor(promptText, names) {
  if (typeof promptText !== 'string' || !promptText.trim()) return false;
  // At least 3 letters, as isBrandedPrompt asks (a 2-letter label would
  // match ordinary words).
  const list = (Array.isArray(names) ? names : [names])
    .filter((n) => typeof n === 'string' && n.replace(/[\s-]/g, '').length >= 3);
  if (list.length === 0) return false;
  // Hosts first, then the longest spelling, so "pipedrive.com" is one
  // reference, not "pipedrive" + ".com" (the letter patterns are longer
  // regex sources, so sort on the spellings, not the sources).
  const ordered = [...list].sort((a, b) => (
    (Number(b.includes('.')) - Number(a.includes('.'))) || (b.replace(/[\s-]/g, '').length - a.replace(/[\s-]/g, '').length)
  ));
  const patterns = [...new Set(ordered.map(spellingPattern))];
  const taken = [];
  let named = 0;
  for (const p of patterns) {
    const re = new RegExp(p, 'giu');
    let m;
    while ((m = re.exec(promptText)) !== null) {
      if (m[0].length === 0) { re.lastIndex += 1; continue; }
      const at = m.index;
      const end = at + m[0].length;
      if (taken.some(([a, b]) => at < b && end > a)) continue;
      const latin = /^[\x20-\x7E]+$/.test(m[0]);
      const wordChar = latin ? LATIN_WORD : ANY_WORD;
      const prev = promptText.slice(Math.max(0, at - 1), at);
      const next = promptText.slice(end, end + 1);
      if ((prev && wordChar.test(prev)) || (next && wordChar.test(next))) continue;
      taken.push([at, end]);
      named += 1;
      const before = promptText.slice(Math.max(0, at - 40), at);
      const after = promptText.slice(end, end + 30);
      const reference = REFERENCE_BEFORE.test(before) || REFERENCE_AFTER.test(after)
        || PROMPT_EXTRA_BEFORE.test(before)
        || (PROMPT_LIKE_BEFORE.test(before) && PROMPT_BUT_AFTER.test(after))
        || THAI_REFERENCE_BEFORE.test(before) || THAI_REFERENCE_AFTER.test(after);
      if (!reference) return false;
    }
  }
  return named > 0;
}

/** Inline copy of aiTrackerVisibility.isMeasured (that module must stay free
 *  of require() calls, and this one is loaded by it indirectly). */
function measured(p) {
  return !!p && !p.error && !p.noAnswer;
}

/** One answer becomes "only as the subject" (not scored, not a miss). */
function markSubjectOnly(p, rule) {
  if (!measured(p)) return;
  // The engine named the brand: counted as a mention, or already flagged by
  // the answer-side rule (Perplexity on "best Pipedrive alternatives"). Read
  // once, before this rule's own flags (idempotent: subjectRule is set then).
  if (!p.subjectRule && (p.mentioned || p.ownSubjectOnly === true || hasTargetEntry(p))) p.mentionedAsSubject = true;
  p.mentioned = false;
  p.position = null;
  p.normalizedPosition = null;
  p.rank = null;
  p.rankTotal = null;
  p.ownSubjectOnly = true;
  p.subjectRule = rule;
  dropTargetEntry(p);
}

/** True when the answer's brand list holds the own brand's entry. */
function hasTargetEntry(p) {
  return Array.isArray(p?.brandRanking) && p.brandRanking.some((b) => b && b.isTargetBrand);
}

/**
 * Review fix (v3): the scan engine's invariant is "an own entry in
 * brandRanking <=> mentioned" (analyzeResponse: mentioned = !!targetEntry).
 * An answer made not-mentioned at read time (subject only, "Not my brand")
 * keeps no own entry, or the competitor table's own row, share of voice and
 * the trend's share (aggregateCompetitors, which count the own entry) kept
 * counting the mention the score no longer counts.
 */
function dropTargetEntry(p) {
  if (hasTargetEntry(p)) p.brandRanking = p.brandRanking.filter((b) => !(b && b.isTargetBrand));
}

/**
 * H1, read time: apply THE RULE to stored scans in place (each scan once).
 * `names`: brandSpellings(domain, aliases), or the domain label alone (the
 * shared normalizeScansInPlace hook). Idempotent. Returns `scans`.
 */
function applySubjectOnlyPrompts(scans, names) {
  const list = (Array.isArray(names) ? names : [names]).filter((n) => typeof n === 'string' && n.trim());
  if (list.length === 0) return scans;
  const memo = new Map();
  const seen = new Set();
  for (const scan of Array.isArray(scans) ? scans : []) {
    if (!scan || typeof scan !== 'object' || seen.has(scan)) continue;
    seen.add(scan);
    for (const r of scan.results || []) {
      const text = typeof r?.prompt === 'string' ? r.prompt : '';
      if (!text.trim()) continue;
      let hit = memo.get(text);
      if (hit === undefined) {
        hit = isSubjectOnlyPromptFor(text, list);
        memo.set(text, hit);
      }
      if (!hit) continue;
      r.subjectOnlyPrompt = true;
      for (const p of r.platforms || []) markSubjectOnly(p, 'prompt');
    }
  }
  return scans;
}

// ─────────────────────────────────────────────────────────────────────────────
// Test report v3, UX #1 (contract 1): user corrections of one answer.
// Stored on the prompt (AiTrackerPrompt.corrections), applied at READ time to
// that prompt + engine result of that scan:
//  - not_my_brand: the brand counts as not mentioned (no rank) there, a
//    scorable miss;
//  - subject_only: the answer is "only as the subject" (not scored).
// The served platform result carries `correction` so the UI can show it and
// offer Undo. A scan whose answers were corrected has its recorded score
// recomputed from them (the trend point then agrees with the headline).
// ─────────────────────────────────────────────────────────────────────────────

const CORRECTION_KINDS = ['not_my_brand', 'subject_only'];
const CORRECTIONS_MAX = 200;

/** The served form of a prompt's stored corrections (newest last). */
function serializeCorrections(list) {
  return (Array.isArray(list) ? list : [])
    .filter((c) => c && CORRECTION_KINDS.includes(c.kind) && typeof c.engine === 'string')
    .map((c) => ({
      engine: c.engine,
      kind: c.kind,
      scanId: c.scanId ? String(c.scanId) : null,
      createdAt: c.createdAt ? new Date(c.createdAt).toISOString() : null,
    }));
}

/**
 * The corrections list after one request (pure). Setting replaces any earlier
 * correction of the same engine and scan; `clear` removes it.
 */
function nextCorrections(existing, { engine, kind, scanId, clear = false, now = new Date() }) {
  const sid = scanId ? String(scanId) : null;
  const kept = (Array.isArray(existing) ? existing : []).filter((c) => !(
    c && c.engine === engine && String(c.scanId || '') === String(sid || '')
  ));
  if (clear) return kept;
  kept.push({ engine, kind, scanId: sid, createdAt: now });
  return kept.slice(-CORRECTIONS_MAX);
}

/**
 * Apply the prompts' corrections to stored scans in place (each scan once).
 * `prompts`: lean AiTrackerPrompt docs (or { _id, corrections }). Returns the
 * number of answers corrected.
 */
function applyPromptCorrections(scans, prompts) {
  const byPrompt = new Map();
  for (const pr of Array.isArray(prompts) ? prompts : []) {
    const list = Array.isArray(pr?.corrections) ? pr.corrections.filter((c) => c && CORRECTION_KINDS.includes(c.kind) && c.scanId) : [];
    if (list.length > 0 && pr._id) byPrompt.set(String(pr._id), list);
  }
  if (byPrompt.size === 0) return 0;
  let count = 0;
  const seen = new Set();
  for (const scan of Array.isArray(scans) ? scans : []) {
    if (!scan || typeof scan !== 'object' || seen.has(scan) || !scan._id) continue;
    seen.add(scan);
    const sid = String(scan._id);
    let corrected = false;
    for (const r of scan.results || []) {
      const list = byPrompt.get(String(r?.promptId || ''));
      if (!list) continue;
      for (const c of list) {
        const p = (r.platforms || []).find((x) => x && x.platformId === c.engine);
        if (!measured(p)) continue;
        // Review fix (v3): the answer as delivered in that scan, or a later
        // scan's carried copy of it (Tracker 2.0 T4: an engine not due on a
        // run, e.g. Claude weekly on a daily prompt). The dashboard shows the
        // copy in the newest scan, so the correction must follow it there.
        const own = String(c.scanId) === sid;
        const copy = !own && p.carried === true && !!p.carriedFrom
          && String(p.carriedFrom.scanId || '') === String(c.scanId);
        if (!own && !copy) continue;
        if (c.kind === 'subject_only') {
          markSubjectOnly(p, 'correction');
        } else {
          p.mentioned = false;
          p.position = null;
          p.normalizedPosition = null;
          p.rank = null;
          p.rankTotal = null;
          p.ownSubjectOnly = false;
          if (p.subjectRule) delete p.subjectRule;
          // Review fix (v3): not mentioned anywhere (competitor table, share).
          dropTargetEntry(p);
        }
        p.correction = c.kind;
        corrected = true;
        count += 1;
      }
    }
    // The recorded score was taken before the correction: recompute the point.
    if (corrected && scan.recorded && typeof scan.recorded === 'object') {
      scan.recorded = { ...scan.recorded, scoreVersion: null };
    }
  }
  return count;
}

/**
 * Every read-time prompt rule in one call (dashboard and monitor list):
 * corrections first (a user's "not my brand" wins), then THE subject-only
 * rule with the tracker's aliases. `tracker`: { domain, brandAliases? }.
 */
function applyReadRules(scans, { tracker = null, prompts = [] } = {}) {
  applyPromptCorrections(scans, prompts);
  const domain = tracker && typeof tracker.domain === 'string' ? tracker.domain : '';
  if (domain) applySubjectOnlyPrompts(scans, brandSpellings(domain, tracker.brandAliases));
  return scans;
}

module.exports = {
  trackedEnginesError,
  isSubjectOnlyPrompt,
  buildDefaultSuggestions,
  dropSubjectOnlySuggestions,
  // Test report v3 (H1, UX #1)
  brandSpellings,
  isSubjectOnlyPromptFor,
  applySubjectOnlyPrompts,
  CORRECTION_KINDS,
  CORRECTIONS_MAX,
  serializeCorrections,
  nextCorrections,
  applyPromptCorrections,
  applyReadRules,
  __test: { REFERENCE_BEFORE, REFERENCE_AFTER, markSubjectOnly },
};
