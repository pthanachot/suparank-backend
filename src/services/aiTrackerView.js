'use strict';

/**
 * The read-side view of an AI Tracker monitor, shared by the dashboard
 * (aiTrackerController) and the client report (reportService), so both
 * describe the same answers: each active prompt's latest DELIVERED result.
 */

const {
  aggregateCompetitors, isSameBrand, extractBrand, canonicalBrandName,
  isNonCompetitorBrand, isPublisherName, isSourceSiteName, rankByAnswerText, ownMentionStats, preferDisplayName,
  answerMentionSpans,
} = require('./aiTrackerScanEngine');
// Google surfaces: the one "is this result scored" rule (not errored, not
// noAnswer). aiTrackerVisibility has no requires, so there is no cycle.
const { isMeasured } = require('./aiTrackerVisibility');

/**
 * Did this prompt deliver? At least one engine answered (not errored). A
 * prompt dropped mid-scan (locked), skipped by its per-prompt engine filter,
 * or failed on every engine gave the user nothing: it is not billed and its
 * schedule does not advance, so it stays due.
 *
 * Google surfaces: a noAnswer result (Google showed no AI Overview / AI Mode
 * answer) is NOT an error, so it counts as delivered here on purpose (Google
 * was asked and answered "no AI answer", and DataForSEO billed it). Metrics
 * leave it out via isMeasured. A prompt whose only delivered engines are
 * noAnswer therefore becomes the prompt's current state (buildEffectiveScan,
 * resultsAsOf): it shows "No AI answer", not an older measured answer.
 *
 * Tracker 2.0 (T4): a CARRIED entry (an engine not asked on this run, its last
 * answer copied forward, services/aiTrackerCarry) is not a delivery. A run
 * whose asked engines all failed is not billed and stays due, and readers
 * keep the prompt's previous delivered result, which holds the same carried
 * answers. When a result IS delivered, its carried entries count like fresh
 * ones everywhere (the latest known answer per engine).
 */
function promptDelivered(result) {
  return Array.isArray(result?.platforms) && result.platforms.some((p) => p && !p.error && !p.carried);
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
  const usedLegacy = results.length > 0 && !hasRankings && Array.isArray(legacyCompetitors) && legacyCompetitors.some((c) => !c.isOwn);
  if (usedLegacy) competitorResults = legacyCompetitors;
  // The legacy stored totals were not built with the exclusion.
  if (hidden.length > 0) {
    competitorResults = competitorResults.filter((c) => c.isOwn || !isHidden(c.name));
  }
  // QA retest 3 (T3): nor without review sites ("TechRadar" in a Dec 5
  // scan). No answer text exists for these totals, so by name
  // (isSourceSiteName). Review round (#9): a flag, not an identity check,
  // which failed once the hidden filter above had made a new array.
  if (usedLegacy) {
    competitorResults = competitorResults.filter((c) => c.isOwn || !isSourceSiteName(c.name, ownBrand));
  }
  return { results, competitorResults };
}

// ═══════════════════════════════════════════════════════════════════════════
// READ-TIME NORMALIZATION (QA retest 3: T3, T4, T6, R1)
// Stored answers keep the names and lists their analysis wrote. Every read
// passes them through the same rules new scans use, so an older range never
// shows "Zoho CRM", "TechRadar" or Gmail where a new scan shows "Zoho".
// ═══════════════════════════════════════════════════════════════════════════

/**
 * A platform result's brandRanking as the current rules see it. Returns a NEW
 * array of new entries; never mutates `plat`.
 *  - names canonical (canonicalBrandName: "HubSpot Sales Hub" → "HubSpot");
 *  - isSameBrand duplicates merged: mention counts summed, the first place
 *    kept, the name by preferDisplayName (capitalised, then most-mentioned);
 *  - non-competitors dropped (isNonCompetitorBrand): with the answer text,
 *    review aggregators, sites named only as a source and integration
 *    partners; without it, review aggregators only for a list analysed under
 *    the per-answer rule (it carries `excludedBrands`: its drops were made
 *    with the text at scan time), and also press and review media by name
 *    (isSourceSiteName) for an older list;
 *  - a name every spelling of which is lower-case and has no dot shows with
 *    a capital first letter ("zoho crm" → "Zoho"; "monday.com" stays);
 *  - a non-target entry that is the own brand is dropped (the own brand is
 *    the target entry; aggregateCompetitors never counts it either);
 *  - the target entry is kept (copied), its name display-cased when stored
 *    all lower case (R4: "pipedrive" → "Pipedrive").
 * Review round (perf): the result is memoized per (answer text, own brand,
 * list) in a bounded map, so a dashboard read that re-normalizes the same
 * stored lists (polling, every trend point) does the work once; each call
 * still returns new entry objects.
 */
const LIST_MEMO_LIMIT = 10000;
const ANSWER_MEMO_LIMIT = 500;
const listMemo = new Map(); // answer text ('' when none) → Map(list signature → entries)
let listMemoSize = 0;
function normalizePlatformBrands(plat, ownBrand) {
  const list = Array.isArray(plat?.brandRanking) ? plat.brandRanking : [];
  const text = typeof plat?.aiResponse === 'string' && plat.aiResponse.trim() ? plat.aiResponse : null;
  const olderList = !text && !Array.isArray(plat?.excludedBrands);
  let sig = `${ownBrand || ''}\u0001${olderList ? 1 : 0}`;
  for (const b of list) sig += b ? `\u0003${b.isTargetBrand ? 1 : 0}${b.brandName}\u0002${b.mentionCount}` : '\u0003';
  let perText = listMemo.get(text || '');
  if (perText === undefined) {
    if (listMemo.size >= ANSWER_MEMO_LIMIT || listMemoSize >= LIST_MEMO_LIMIT) { listMemo.clear(); listMemoSize = 0; }
    perText = new Map();
    listMemo.set(text || '', perText);
  }
  let cached = perText.get(sig);
  if (cached === undefined) {
    if (listMemoSize >= LIST_MEMO_LIMIT) {
      listMemo.clear();
      listMemoSize = 0;
      perText = new Map();
      listMemo.set(text || '', perText);
    }
    cached = normalizeListUncached(list, text, ownBrand, olderList);
    perText.set(sig, cached);
    listMemoSize++;
  }
  return cached.map((e) => ({ ...e }));
}

function normalizeListUncached(list, text, ownBrand, olderList) {
  const opts = { ownBrand: ownBrand || null };
  const out = [];
  for (const b of list) {
    if (!b || typeof b.brandName !== 'string' || !b.brandName.trim()) continue;
    // Entries carry exactly the stored fields (the subdocument _id is not
    // served), so a memoized result is the same for every equal list.
    if (b.isTargetBrand) {
      // QA retest 4 (R4): an entry stored all lower case ("pipedrive") reads
      // as the display name ("Pipedrive"); "HubSpot" and "monday.com" stay.
      out.push({ brandName: displayCase(b.brandName), isTargetBrand: true, mentionCount: b.mentionCount });
      continue;
    }
    const name = canonicalBrandName(b.brandName) || b.brandName.trim();
    if (ownBrand && isSameBrand(name, ownBrand)) continue;
    if (text ? isNonCompetitorBrand(name, text, opts) : isPublisherName(name, ownBrand)) continue;
    if (olderList && isSourceSiteName(name, ownBrand)) continue;
    const count = Number.isFinite(b.mentionCount) ? b.mentionCount : 1;
    const existing = out.find((e) => !e.isTargetBrand && isSameBrand(e.brandName, name));
    if (existing) {
      const merged = existing.mentionCount + count;
      if (/[A-Z]/.test(name)) existing._anyUpper = true;
      if (preferDisplayName(name, count, existing.brandName, existing._nameCount)) {
        existing.brandName = name;
        existing._nameCount = count;
      }
      existing.mentionCount = merged;
      continue;
    }
    out.push({ brandName: name, isTargetBrand: false, mentionCount: count, _nameCount: count, _anyUpper: /[A-Z]/.test(name) });
  }
  return out.map(({ _nameCount, _anyUpper, ...e }) => (
    e.isTargetBrand || _anyUpper ? e : { ...e, brandName: displayCase(e.brandName) }
  ));
}

/**
 * Review round (#11): a name seen only in lower case and without a dot gets a
 * capital first letter for display ("zoho" → "Zoho"). A dotted name is a
 * domain-style brand and stays as written ("monday.com").
 */
function displayCase(name) {
  if (typeof name !== 'string' || !name || /[A-Z]/.test(name) || name.includes('.')) return name;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** The target's 1-based place and the list length, or nulls. */
function rankOfTarget(list) {
  const i = Array.isArray(list) ? list.findIndex((b) => b && b.isTargetBrand) : -1;
  return i >= 0 ? { rank: i + 1, rankTotal: list.length } : { rank: null, rankTotal: null };
}

/**
 * Normalize lean scan docs in place for reading (each scan object once, so
 * the dashboard's carryScans and recentScans, which share objects, are not
 * done twice). For every non-error platform result:
 *  - brandRanking = normalizePlatformBrands(...);
 *  - `rank`/`rankTotal` (R1) when missing: the target's place in that list,
 *    when the answer is ranked (non-empty list, not degraded) and mentioned;
 *  - `ownSubjectOnly` (T6) when missing and the answer text is loaded: the
 *    prose names the brand, but only as the subject (ownMentionStats).
 * Idempotent: a second pass changes nothing. Returns `scans`.
 */
// Answers whose stored place was recounted on read (QA retest 4, T3). A
// recount needs the answer text, which is loaded only for some trend points,
// so computeChanges must not compare a recounted place with a stored one whose
// text was not loaded (review round #4: a false "Rank improved 2nd → 1st").
const recountedRanks = new WeakSet();

/** True when one side's place was recounted from its text and the other's
 *  text was not loaded: the two places are not counted alike. */
function rankBasisDiffers(a, b) {
  const hasText = (p) => typeof p?.aiResponse === 'string' && p.aiResponse.trim() !== '';
  return (!!a && recountedRanks.has(a) && !hasText(b)) || (!!b && recountedRanks.has(b) && !hasText(a));
}

function normalizeScansInPlace(scans, ownBrand) {
  const seen = new Set();
  for (const scan of Array.isArray(scans) ? scans : []) {
    if (!scan || typeof scan !== 'object' || seen.has(scan)) continue;
    seen.add(scan);
    for (const r of scan.results || []) {
      for (const p of r?.platforms || []) {
        // Google surfaces: a noAnswer result has no list or text to normalize.
        if (!isMeasured(p)) continue;
        p.brandRanking = normalizePlatformBrands(p, ownBrand);
        const ranked = p.brandRanking.length > 0 && !p.analysisDegraded;
        if (p.rank == null) {
          const { rank, rankTotal } = ranked && p.mentioned ? rankOfTarget(p.brandRanking) : { rank: null, rankTotal: null };
          p.rank = rank;
          p.rankTotal = rankTotal;
        } else if (ranked && p.mentioned) {
          // QA retest 4 (T3): the stored place counted names the current
          // rules drop (an integration list stored as "1st of 4" with Gmail,
          // Zoom and Zapier). The list keeps its text order, so the target's
          // place in the cleaned list is the place under today's rules. Only
          // when the cleaned list is shorter than the stored total (names
          // were dropped); otherwise the stored place stands. The scaled
          // `position` (the score) stays as recorded.
          const now = rankOfTarget(p.brandRanking);
          if (now.rank != null && Number.isFinite(p.rankTotal) && now.rankTotal < p.rankTotal) {
            p.rank = now.rank;
            p.rankTotal = now.rankTotal;
            recountedRanks.add(p);
          }
        }
        if (p.ownSubjectOnly == null && typeof p.aiResponse === 'string' && p.aiResponse.trim()) {
          const spellings = [ownBrand, ...p.brandRanking.filter((b) => b.isTargetBrand).map((b) => b.brandName)];
          const { raw, counted } = ownMentionStats(p.aiResponse, spellings);
          p.ownSubjectOnly = !p.mentioned && raw > 0 && counted === 0;
        }
      }
    }
  }
  // Test report v3 (H1, lane E): the prompt-level subject-only rule, so every
  // reader of normalized scans (dashboard, client report, scan emails) treats
  // every engine of "best <brand> alternatives" alike. Required at call time
  // (aiTrackerPromptRules requires this module).
  require('./aiTrackerPromptRules').applySubjectOnlyPrompts(scans, ownBrand ? [ownBrand] : []);
  return scans;
}

/**
 * Re-measure a stored answer with the CURRENT rules (QA retest 3, T1): the
 * diff across a rankMethod change compares like with like. Re-runs
 * rankByAnswerText on the normalized stored list and the answer text. Null
 * when there is no answer text, or the result errored or was degraded (no
 * ranking to re-measure). Pure: `plat` is not changed.
 * Returns { mentioned, rank, rankTotal, brandRanking }.
 */
function remeasurePlatform(plat, targetBrand) {
  // Google surfaces: a noAnswer result has nothing to re-measure.
  if (!isMeasured(plat) || plat.analysisDegraded) return null;
  if (typeof plat.aiResponse !== 'string' || !plat.aiResponse.trim()) return null;
  const list = normalizePlatformBrands(plat, targetBrand);
  const brandRanking = rankByAnswerText(list, plat.aiResponse, targetBrand);
  const { rank, rankTotal } = rankOfTarget(brandRanking);
  return { mentioned: rank !== null, rank, rankTotal, brandRanking };
}

/**
 * UX audit (Dec 2026, H8): the measured mention spans of one served answer
 * (answerMentionSpans), for the answer highlights. `plat.brandRanking` must be
 * the list the serializer maps one-to-one (normalized on read), so each
 * span's `b` indexes the served brandRanking. `resolveName` (optional) is the
 * serializer's display-name resolver: the served spelling is searched too.
 * [] for an errored answer, no text, or nothing to find. Memoized per answer
 * text + list + names in a bounded map (polling re-serves the same answers).
 * Review fix: least recently used out (it was cleared whole when full, so one
 * large read emptied it for everyone). Served only with one prompt's answers
 * (the prompt history), never for every prompt of a dashboard or scan.
 */
const spanMemo = new Map(); // answer text → Map(list signature → spans)
function mentionSpansOf(plat, ownBrand, resolveName = null) {
  if (!isMeasured(plat)) return [];
  const text = typeof plat.aiResponse === 'string' ? plat.aiResponse : '';
  if (!text.trim()) return [];
  const list = Array.isArray(plat.brandRanking) ? plat.brandRanking : [];
  if (list.length === 0 && !ownBrand) return [];
  const altNames = list.map((b) => (
    b && !b.isTargetBrand && typeof b.brandName === 'string' && typeof resolveName === 'function' ? resolveName(b.brandName) : null
  ));
  // v3 review (lane G): the spans depend on the monitor's brand profile in
  // scope (aliases, look-alikes), so it is part of the key.
  let sig = `${ownBrand || ''}\u0005${require('./aiTrackerBrandProfile').profileKey()}`;
  list.forEach((b, i) => { sig += `\u0003${b && b.isTargetBrand ? 1 : 0}${b ? b.brandName : ''}\u0002${altNames[i] || ''}`; });
  let perText = spanMemo.get(text);
  if (perText === undefined) {
    while (spanMemo.size >= ANSWER_MEMO_LIMIT) spanMemo.delete(spanMemo.keys().next().value);
    perText = new Map();
  } else {
    spanMemo.delete(text); // re-inserted below as the most recent
  }
  spanMemo.set(text, perText);
  let spans = perText.get(sig);
  if (spans === undefined) {
    if (perText.size >= 20) perText.clear();
    spans = answerMentionSpans(text, list, ownBrand, { altNames });
    perText.set(sig, spans);
  }
  return spans.map((s) => ({ ...s }));
}

/**
 * One display name per brand for every name the API serves (QA retest 3,
 * T4): the canonical name ("Zoho CRM" → "Zoho"), mapped onto the first of
 * `tableNames` (the monitor's competitor table) that is the same brand, so a
 * chip, a ranking, a change item and a table row always agree. Names not in
 * the table stay canonical, with a capital first letter when written only in
 * lower case without a dot (displayCase). Returns (name) => displayName.
 */
function brandNameResolver(tableNames) {
  const table = (Array.isArray(tableNames) ? tableNames : [])
    .filter((n) => typeof n === 'string' && n.trim());
  const cache = new Map();
  return (name) => {
    if (typeof name !== 'string' || !name.trim()) return name;
    if (cache.has(name)) return cache.get(name);
    const canonical = canonicalBrandName(name) || name.trim();
    const hit = table.find((t) => isSameBrand(t, canonical));
    const out = hit || displayCase(canonical);
    cache.set(name, out);
    return out;
  };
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
      // Google surfaces: a noAnswer result has no answer to read the name from.
      if (!isMeasured(p)) continue;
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
  // QA retest 3 (T4): a capitalised spelling first ("Pipedrive" over
  // "pipedrive", which a tie used to pick), then the most common.
  let best = null;
  for (const [name, count] of counts) {
    if (!best || preferDisplayName(name, count, best[0], best[1])) best = [name, count];
  }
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

/**
 * UX audit (D2): ids of the scans that hold an answer stored before the
 * subject-only flag existed (ownSubjectOnly missing), which does not name the
 * brand, to a prompt whose text names it (the only prompts where the brand
 * can be the subject). Their answer text lets normalizeScansInPlace derive
 * the flag, so old points leave those answers out of the score like new ones.
 * Needs `results.prompt` and the platforms' mentioned/error/ownSubjectOnly
 * (and noAnswer, when projected).
 * Shared by the dashboard (aiTrackerController) and the client report.
 *
 * Google surfaces (performance trap): a noAnswer result is never a legacy
 * answer. runScan writes ownSubjectOnly false on it, and it is skipped here
 * too, so a "no AI Overview" result on a branded prompt never triggers an
 * answer-text re-read of its scan on every dashboard and report read.
 */
function legacySubjectOnlyScanIds(scans, ownBrand) {
  const key = String(ownBrand || '').toLowerCase().replace(/[\s-]/g, '');
  const ids = new Set();
  if (key.length < 3) return ids;
  for (const scan of scans || []) {
    const hit = (scan?.results || []).some((r) => {
      const text = String(r?.prompt || '').toLowerCase().replace(/[\s-]/g, '');
      if (!text.includes(key)) return false;
      return (r.platforms || []).some((p) => isMeasured(p) && !p.mentioned && p.ownSubjectOnly == null);
    });
    if (hit && scan._id) ids.add(scan._id.toString());
  }
  return ids;
}

/**
 * How far before a trend point's scan its carry-forward reaches (a monthly
 * prompt's last answer). One reach for the dashboard trend (loadDashboardScans,
 * while a point is recomputed from its answers) and the client report
 * (reportService._loadTrendCarry), so both score a scan alike.
 */
const TREND_CARRY_MS = 35 * 24 * 60 * 60 * 1000;

/**
 * Each prompt's latest DELIVERED result at or before `cutoff` (null: no
 * cutoff) across `scansDesc` (newest first), for the prompt ids `include`
 * accepts. The carry-forward the dashboard's trend points use
 * (aiTrackerController computeTrendData), shared with the client report.
 */
function resultsAsOf(scansDesc, include, cutoff = null) {
  const byPrompt = new Map();
  for (const scan of scansDesc || []) {
    if (!scan?.completedAt || (cutoff && scan.completedAt > cutoff)) continue;
    for (const r of scan.results || []) {
      const pid = r?.promptId?.toString();
      if (pid && !byPrompt.has(pid) && include(pid) && promptDelivered(r)) byPrompt.set(pid, { result: r, scan });
    }
  }
  return [...byPrompt.values()];
}

// ── Dec 19 QA (C2): the engine set of a scan and fair comparisons ──────────
// A scan's engines and how each answered ('app' = the ChatGPT / Gemini app or
// a Google surface, 'api' = the vendor API; a missing source is 'api': every
// older answer came from an API, except a Google surface's, which is 'app').
// Scans store it (AiTrackerScan.engines);
// older ones derive it from their results. Scores and changes compare only
// the engines both scans have with the same source.

// Review fix: the Google surfaces (DataForSEO SERP) only ever answer as the
// app, so a result of theirs without `source` is 'app', never 'api'.
const APP_ONLY_ENGINES = new Set(require('../config/aiTrackerEngines').GOOGLE_PLATFORM_IDS);
/** The stated source, else the engine's only one (Google surfaces), else null. */
const statedSourceOf = (p) => {
  if (!p) return null;
  if (p.source === 'app' || p.source === 'api') return p.source;
  return APP_ONLY_ENGINES.has(p.platformId) ? 'app' : null;
};
const sourceOf = (p) => statedSourceOf(p) || 'api';

/** [{ id, source }] from a scan's results: every engine with an entry
 *  (carried copies too: they are this run's view of that engine). Per engine,
 *  the source of its delivered answers ('app' when any is from the app).
 *  Review fix: an engine whose every entry failed has no known method (a
 *  failed answer stores no source): its source is that of a failed entry that
 *  states one, else null ("unknown"), which compares with either method. It
 *  was 'api', so a day the ChatGPT app (or a Google surface) failed for every
 *  prompt read as "method changed" twice: that day and the next. Sorted by id. */
function deriveEngineSet(results) {
  const byId = new Map();
  for (const r of results || []) {
    for (const p of (r && r.platforms) || []) {
      if (!p || typeof p.platformId !== 'string' || !p.platformId) continue;
      const e = byId.get(p.platformId) || { delivered: null, failed: null };
      if (!p.error) {
        if (e.delivered !== 'app') e.delivered = sourceOf(p);
      } else {
        const stated = statedSourceOf(p);
        if (stated && e.failed !== 'app') e.failed = stated;
      }
      byId.set(p.platformId, e);
    }
  }
  return [...byId.entries()]
    .map(([id, e]) => ({ id, source: e.delivered || e.failed || null }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The scan's stored engine set, else derived from its results. [] when
 *  unknown. A source is 'app', 'api' or null (no answer: method unknown). */
function scanEngineSet(scan) {
  if (!scan || typeof scan !== 'object') return [];
  if (Array.isArray(scan.engines) && scan.engines.length > 0) {
    return scan.engines
      .filter((e) => e && typeof e.id === 'string' && e.id)
      .map((e) => ({ id: e.id, source: e.source === null ? null : e.source === 'app' ? 'app' : 'api' }));
  }
  return deriveEngineSet(scan.results);
}

/**
 * The comparison between a scan (`current`) and an earlier one (`previous`):
 * `engines` = ids both have with the same source; `excluded` = the others,
 * each with why ('added', 'removed', 'method_changed'); `newBaseline` = no
 * engine is comparable (deltas null, no changes); `changed` = the engine set
 * or a method differs; `baselineReason` = 'method_changed' when some engine
 * changed method, else 'engines_changed' (null when nothing changed).
 * Null when either side's engines are unknown (nothing to filter by).
 */
function compareEngineSets(current, previous) {
  const cur = scanEngineSet(current);
  const prev = scanEngineSet(previous);
  if (cur.length === 0 || prev.length === 0) return null;
  const prevById = new Map(prev.map((e) => [e.id, e.source]));
  const curIds = new Set(cur.map((e) => e.id));
  const engines = [];
  const excluded = [];
  for (const e of cur) {
    const before = prevById.get(e.id);
    if (!prevById.has(e.id)) excluded.push({ id: e.id, reason: 'added' });
    // An unknown method (null: every answer failed) is no method change.
    else if (before != null && e.source != null && before !== e.source) excluded.push({ id: e.id, reason: 'method_changed', from: before, to: e.source });
    else engines.push(e.id);
  }
  for (const e of prev) if (!curIds.has(e.id)) excluded.push({ id: e.id, reason: 'removed' });
  const changed = excluded.length > 0;
  return {
    engines,
    excluded,
    newBaseline: engines.length === 0,
    changed,
    baselineReason: !changed ? null : excluded.some((x) => x.reason === 'method_changed') ? 'method_changed' : 'engines_changed',
  };
}

/** Results with only the engines in `engineIds` (an array or Set). */
function restrictToEngines(results, engineIds) {
  const ids = engineIds instanceof Set ? engineIds : new Set(engineIds || []);
  return (results || []).map((r) => ({ ...r, platforms: ((r && r.platforms) || []).filter((p) => p && ids.has(p.platformId)) }));
}

/** True when two answers of one engine came the same way (app vs API). */
function sameAnswerSource(a, b) {
  return sourceOf(a) === sourceOf(b);
}

module.exports = {
  // Dec 19 QA (C2): engine sets and fair comparisons.
  deriveEngineSet, scanEngineSet, compareEngineSets, restrictToEngines, sameAnswerSource,
  promptDelivered, buildEffectiveScan, brandDisplayName, isBrandedPrompt,
  // UX audit (score lane, D1/D2): shared by the dashboard and the report.
  legacySubjectOnlyScanIds, resultsAsOf, TREND_CARRY_MS,
  // QA retest 3 (T1, T3, T4, T6, R1): read-time normalization of stored scans.
  normalizePlatformBrands, normalizeScansInPlace, remeasurePlatform, brandNameResolver,
  // QA retest 4 (T3, review round #4).
  rankBasisDiffers,
  // UX audit (H8): mention spans for the answer highlights.
  mentionSpansOf,
};
