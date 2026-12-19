/**
 * Analysis failure classification + user-facing copy (QA Nov 2026: B09, B40).
 *
 * Before this, runAnalysis stored the raw engine error ("Engine returned 502:
 * openrouter returned status 401: {"error":...}") in content.analysisError and
 * getBenchmark sent it to the browser verbatim, and only timeouts and dropped
 * connections were treated as "our fault" (free retry). A provider credential
 * failure, a rate limit or an engine 5xx was billed back to the customer: the
 * UI fell through to the paid /reanalyze.
 *
 * Now every failure maps to a STABLE CODE plus friendly copy. The raw error is
 * logged server-side only and never stored or sent.
 *
 * Stored format (Content):
 *   analysisErrorCode: '<code>'                       (new field)
 *   analysisError:     'transient: <friendly copy>'   when the retry is free
 *                      '<friendly copy>'              when it is not
 * The `transient: ` prefix is kept because the current editor (and
 * retryAnalysis) key the free-retry affordance off it. New clients should read
 * the response fields from presentAnalysisError instead.
 */

const FREE_PREFIX = 'transient: ';

// code → { retryFree, message }. Copy rule: no em dashes, no internals.
const CODES = Object.freeze({
  engine_timeout: {
    retryFree: true,
    message: 'The analysis took too long to finish. This was a problem on our side, so trying again is free.',
  },
  engine_unavailable: {
    retryFree: true,
    message: 'We could not reach the analysis service. This was a problem on our side, so trying again is free.',
  },
  engine_busy: {
    retryFree: true,
    message: 'The analysis service is busy right now. Please try again in a minute. Trying again is free.',
  },
  server_restart: {
    retryFree: true,
    message: 'The analysis was interrupted while our servers restarted. Trying again is free.',
  },
  provider_auth: {
    retryFree: true,
    message: 'An AI service we rely on turned down our request. This is a problem on our side, so trying again is free.',
  },
  provider_rate_limited: {
    retryFree: true,
    message: 'An AI service we rely on is limiting requests right now. Please wait a minute and try again. Trying again is free.',
  },
  server_error: {
    retryFree: true,
    message: 'Something went wrong on our side while analyzing this page. Trying again is free.',
  },
  no_serp_results: {
    retryFree: false,
    message: 'We could not find search results for this keyword. Try a different or broader keyword.',
  },
  no_sources: {
    retryFree: false,
    message: 'We could not read enough competitor pages to build the analysis. Try a different keyword, or run the analysis again later.',
  },
  invalid_request: {
    retryFree: false,
    message: 'This page could not be analyzed with its current setup. Check the target keyword and try again.',
  },
  // QA B40 follow-up: a failure we cannot classify is still ours. Every cause
  // a customer can trigger (no results, no crawlable sources, a refused
  // input) has its own code above, so an unrecognised engine message is a
  // server-side failure and must not route to the paid re-analysis.
  unknown: {
    retryFree: true,
    message: 'Something went wrong on our side while analyzing this page. Trying again is free.',
  },
});

const has = (m, ...needles) => needles.some((n) => m.includes(n));
// Own-property check: CODES['constructor'] / CODES['__proto__'] are truthy
// inherited values, which would present as "undefined" copy.
const isCode = (c) => typeof c === 'string' && Object.prototype.hasOwnProperty.call(CODES, c);

/**
 * Classify a raw failure message (engine body, thrown error, poll result).
 * Order matters: content problems are recognised before the generic 5xx rule,
 * because the engine also 502s on "could not crawl" / "no SERP results".
 */
function classifyAnalysisFailure(raw) {
  const m = String(raw || '').toLowerCase();
  if (!m) return 'unknown';

  // Our own restart sweep / lost job.
  if (has(m, 'interrupted by server restart', 'job lost', 'engine restarted', 'expired or lost to a restart')) {
    return 'server_restart';
  }

  // Content / keyword problems: a retry with the same input will not help.
  if (has(m, 'no serp results')) return 'no_serp_results';
  if (has(m, 'no citations or crawlable sources', 'could not crawl', 'no competitor pages', 'no crawlable')) {
    return 'no_sources';
  }

  // Provider credentials / configuration (an OpenRouter 401 "User not found",
  // a missing key on the engine, our own engine key rejected).
  if (
    /\bstatus (401|403)\b/.test(m) || /\b(401|403)\b.*\b(unauthori[sz]ed|forbidden)\b/.test(m)
    || /engine returned (401|403)\b/.test(m)
    || has(m, 'unauthorized', 'unauthorised', 'invalid api key', 'invalid_api_key', 'incorrect api key',
      'no auth credentials', 'user not found', 'missing or invalid x-internal-key', 'not configured',
      'need openrouter_api_key', 'no openrouter_api_key', 'authentication failed', 'api key')
  ) {
    return 'provider_auth';
  }

  // Rate limits and provider-side quota/credit exhaustion (OpenRouter 402).
  if (
    /\bstatus (429|402)\b/.test(m) || /engine returned 429\b/.test(m)
    || has(m, 'rate limit', 'rate-limit', 'ratelimit', 'too many requests', 'quota exceeded',
      'insufficient credits', 'requires more credits', 'resource exhausted', 'resource_exhausted')
  ) {
    return 'provider_rate_limited';
  }

  // Capacity / queue / polling budget.
  if (has(m, 'analyze capacity', 'retry shortly', 'polling budget', 'did not finish within')) return 'engine_busy';

  // Timeouts.
  if (has(m, 'context deadline exceeded', 'aborted due to timeout', 'timeouterror', 'aborterror', 'etimedout', 'timed out', 'timeout')) {
    return 'engine_timeout';
  }

  // Connection failures. "fetch failed with status N" is the crawler failing
  // on ONE competitor page, and "SERP fetch failed" is the SERP provider (5xx
  // rule below) — neither is us failing to reach the engine.
  if (
    (m.includes('fetch failed') && !m.includes('fetch failed with status') && !m.includes('serp fetch failed'))
    || has(m, 'econnrefused', 'econnreset', 'socket hang up', 'enotfound', 'eai_again', 'network error')
  ) {
    return 'engine_unavailable';
  }

  // Any 5xx from the engine or an upstream provider.
  if (
    /engine returned 5\d\d\b/.test(m) || /\bstatus 5\d\d\b/.test(m) || /api error \(status 5\d\d\)/.test(m)
    || has(m, 'internal server error', 'bad gateway', 'service unavailable', 'gateway timeout', 'serp fetch failed')
  ) {
    return 'server_error';
  }

  // The engine refused the input (400/404/413 not covered above).
  if (/engine returned 4\d\d\b/.test(m)) return 'invalid_request';

  return 'unknown';
}

// ─── AI Search audit D4: analysis inputs ───────────────────────
// What an analysis is about: the primary-keyword list (trimmed, lowercased),
// country, language and contentType. A free retry (transient failure or
// degraded run) is free only while these equal the inputs of that run, so a
// free-class failure cannot buy a free analysis of a different topic (A12).

const IN_PROGRESS = Object.freeze(['pending', 'analyzing']);

const normText = (v) => String(v == null ? '' : v).trim().toLowerCase();
// The schema defaults language to 'en'; a lean read of an older row has no
// field at all. Both must compare equal.
const normLanguage = (v) => normText(v) || 'en';

/** The inputs of an analysis of `content` as it is now. */
function analysisInputsOf(content) {
  const kws = Array.isArray(content?.targetKeywords) ? content.targetKeywords : [];
  return {
    keywords: kws.map(normText).filter(Boolean),
    country: normText(content?.country),
    language: normLanguage(content?.language),
    contentType: String(content?.contentType || '').trim(),
  };
}

/**
 * Same inputs? The full compare (every keyword in order, country, language,
 * contentType) is the D4 free-retry rule and the D3 keep-previous rule.
 * `withContentType: false, primaryOnly: true` compares only what the AI
 * search sample depends on (the PRIMARY keyword, country, language), used for
 * running / stale / outdated (AI Search re-trace N-B6: the engine samples AI
 * answers for keywords[0] only, so a secondary keyword change does not make
 * the AI results outdated).
 */
function sameAnalysisInputs(a, b, { withContentType = true, primaryOnly = false } = {}) {
  if (!a || !b) return false;
  const ka = Array.from(a.keywords || []).map(normText).filter(Boolean);
  const kb = Array.from(b.keywords || []).map(normText).filter(Boolean);
  if (primaryOnly) {
    if ((ka[0] || '') !== (kb[0] || '')) return false;
  } else if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) {
    return false;
  }
  if (normText(a.country) !== normText(b.country)) return false;
  if (normLanguage(a.language) !== normLanguage(b.language)) return false;
  if (withContentType && String(a.contentType || '').trim() !== String(b.contentType || '').trim()) return false;
  return true;
}

// D4: the inputs a stored free retry is bound to. Rows failed before runs
// carried inputs have neither field and keep the old rule (free).
function freeRetryInputsMatch(content) {
  const bound = content?.analysisRetryFreeInputs || content?.analysisInputs;
  return bound ? sameAnalysisInputs(analysisInputsOf(content), bound) : true;
}

// D4: a free-class failure whose keyword or settings changed since. Copy rule:
// plain, no em dashes, no promise about cost (a never-analysed article is
// still free under D1).
const INPUTS_CHANGED_MESSAGE = 'The last analysis did not finish. The keyword or settings changed since then, so the next run is a new analysis.';

// ─── QA R9 item 2 (G7): the free-retry cap ─────────────────────
// At most 3 free analysis retries per article in any 24 hours, counted
// across transient failures, degraded runs and legacy rows that lost their
// AI phrases. A free retry is a full analysis (SERP, crawl, LLM brief, AI
// engines), and while a provider is down D3 used to offer it without limit.
// The start times live in analysisFreeRetryLog (the last FREE_RETRY_CAP
// kept, oldest first). retryFreeAvailable applies the cap, so getBenchmark
// never offers a free button that the route then refuses.
const FREE_RETRY_CAP = 3;
const FREE_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
// The card and the failed-analysis banner say this once the cap is reached
// (the frontend twin is FREE_RETRIES_USED_UP in aiSearchState.ts).
const FREE_RETRIES_USED_UP_MESSAGE = 'Free retries are used up for today. Try again tomorrow, or re-analyze (uses credits).';

// Pricing launch A4 (D7): a lifetime cap of 6 free retries per article on
// top of the 3 per 24 hours. A provider outage used to buy 3 full runs a day
// per article with no end. Counted in analysisFreeRetryTotal ($inc at the
// claim, in the same write as the 24 h log).
const FREE_RETRY_LIFETIME_CAP = 6;
const FREE_RETRIES_LIFETIME_USED_UP_MESSAGE = 'Free retries for this article are used up. Re-analyze uses credits.';

// Pricing launch A4 (D8): at most 3 free first-analysis attempts on an
// article that never reached ready (each was a full run, and a failing
// article could be re-keyworded and rerun free without limit). After that
// the paid re-analysis is the route; it is refunded if it does not complete.
const FIRST_ATTEMPT_CAP = 3;
const FIRST_ATTEMPTS_USED_UP_MESSAGE = 'The free analysis attempts for this article are used up. Re-analyze uses credits.';

const countOf = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** A4: lifetime free retries started on this article. */
function freeRetryLifetimeUsed(content) {
  return countOf(content?.analysisFreeRetryTotal);
}

function freeRetryLifetimeReached(content) {
  return freeRetryLifetimeUsed(content) >= FREE_RETRY_LIFETIME_CAP;
}

/** A4 (D8): never reached ready and its free first attempts are used up. */
function firstAttemptsUsedUp(content) {
  if (!content || content.analyzedAt || content.analysisStatus === 'ready') return false;
  return countOf(content.analysisFirstAttempts) >= FIRST_ATTEMPT_CAP;
}

/** A4 (D8): the claim-time form of the first-attempt cap (missing = 0). */
function firstAttemptCapFilter() {
  return { analysisFirstAttempts: { $not: { $gte: FIRST_ATTEMPT_CAP } } };
}

/** G7: free retries started within the last 24 hours. */
function freeRetriesUsed(content, now = Date.now()) {
  const log = Array.isArray(content?.analysisFreeRetryLog) ? content.analysisFreeRetryLog : [];
  const cutoff = now - FREE_RETRY_WINDOW_MS;
  return log.filter((t) => {
    const ms = new Date(t).getTime();
    return Number.isFinite(ms) && ms > cutoff;
  }).length;
}

function freeRetryCapReached(content, now = Date.now()) {
  return freeRetriesUsed(content, now) >= FREE_RETRY_CAP || freeRetryLifetimeReached(content);
}

/**
 * G7: the claim-time form of the cap, for the free retry's atomic claim.
 * The log holds at most FREE_RETRY_CAP entries in order, so "fewer than 3 in
 * the window" is "fewer than 3 entries, or the oldest is out of the window".
 */
function freeRetryCapFilter(now = Date.now()) {
  const cutoff = new Date(now - FREE_RETRY_WINDOW_MS);
  return {
    $and: [{
      $or: [
        { [`analysisFreeRetryLog.${FREE_RETRY_CAP - 1}`]: { $exists: false } },
        { 'analysisFreeRetryLog.0': { $lte: cutoff } },
      ],
    }],
    // Pricing launch A4: and fewer than 6 free retries ever (missing = 0).
    analysisFreeRetryTotal: { $not: { $gte: FREE_RETRY_LIFETIME_CAP } },
  };
}

/** A4: the $inc that counts one free retry start for the lifetime cap. */
function freeRetryLifetimeInc() {
  return { analysisFreeRetryTotal: 1 };
}

/** G7: the $push that records one free retry start (the last 3 are kept). */
function freeRetryLogPush(now = Date.now()) {
  return { analysisFreeRetryLog: { $each: [new Date(now)], $slice: -FREE_RETRY_CAP } };
}

/** The fields to $set on Content for a failure. Never includes the raw text. */
function failureFields(raw, forcedCode) {
  const code = isCode(forcedCode) ? forcedCode : classifyAnalysisFailure(raw);
  const spec = CODES[code];
  return {
    analysisStatus: 'failed',
    analysisErrorCode: code,
    analysisError: (spec.retryFree ? FREE_PREFIX : '') + spec.message,
  };
}

/**
 * Client view of the stored failure. Handles rows written before this change
 * (no analysisErrorCode; analysisError holds a raw engine message, possibly
 * with the legacy `transient: ` prefix) by classifying the legacy text, so an
 * old OpenRouter-401 failure also gets its free retry.
 *
 * Response fields (getBenchmark):
 *   analysisError         string  same as stored ('transient: ' + copy or copy)
 *   analysisErrorCode     string  stable code, '' when not failed
 *   analysisErrorMessage  string  friendly copy without any prefix, '' when not failed
 *   analysisRetryFree     boolean true → POST /retry-analysis (free); false → /reanalyze (paid)
 */
function presentAnalysisError(content, { ignoreCap = false } = {}) {
  const status = content?.analysisStatus;
  const stored = String(content?.analysisError || '');
  if (status !== 'failed') {
    return { analysisError: '', analysisErrorCode: '', analysisErrorMessage: '', analysisRetryFree: false };
  }
  let code = content?.analysisErrorCode;
  if (!isCode(code)) {
    const legacyText = stored.startsWith('transient:') ? stored.slice('transient:'.length) : stored;
    code = classifyAnalysisFailure(legacyText);
    // A legacy row tagged transient stays free even if its text is unrecognised.
    if (stored.startsWith('transient:') && !CODES[code].retryFree) code = 'server_error';
  }
  const spec = CODES[code];
  // AI Search audit D4/A12: the free retry holds only while the inputs are
  // those of the failed run. Without the 'transient: ' prefix older clients
  // route to the paid path, and the copy no longer promises a free retry.
  if (spec.retryFree && !freeRetryInputsMatch(content)) {
    return {
      analysisError: INPUTS_CHANGED_MESSAGE,
      analysisErrorCode: code,
      analysisErrorMessage: INPUTS_CHANGED_MESSAGE,
      analysisRetryFree: false,
    };
  }
  // Pricing launch A4 (D8): an article that never reached ready and used its
  // 3 free attempts goes the paid route, whatever the failure.
  if (spec.retryFree && firstAttemptsUsedUp(content)) {
    return {
      analysisError: FIRST_ATTEMPTS_USED_UP_MESSAGE,
      analysisErrorCode: code,
      analysisErrorMessage: FIRST_ATTEMPTS_USED_UP_MESSAGE,
      analysisRetryFree: false,
    };
  }
  // QA R9 item 2 (G7): the free retries for today are used up. No 'transient: '
  // prefix either, so an older client does not offer the free route.
  // Pricing launch A4 (D7): or the 6 for this article's lifetime are.
  if (spec.retryFree && !ignoreCap && freeRetryCapReached(content)) {
    const msg = freeRetryLifetimeReached(content) ? FREE_RETRIES_LIFETIME_USED_UP_MESSAGE : FREE_RETRIES_USED_UP_MESSAGE;
    return {
      analysisError: msg,
      analysisErrorCode: code,
      analysisErrorMessage: msg,
      analysisRetryFree: false,
    };
  }
  return {
    analysisError: (spec.retryFree ? FREE_PREFIX : '') + spec.message,
    analysisErrorCode: code,
    analysisErrorMessage: spec.message,
    analysisRetryFree: spec.retryFree,
  };
}

/**
 * AI Search audit D3/D4: would a FREE retry be due, before the G7 cap? True
 * after a free-class failure or a degraded run, while the inputs are
 * unchanged. QA R9 item 2: also for a legacy row whose AI phrases are
 * missing (services/aiSearchRescore). Never while a run is in progress.
 */
function retryFreeDue(content) {
  if (!content || IN_PROGRESS.includes(content.analysisStatus)) return false;
  // Pricing launch A4 (D8): no free retry once the free first attempts of a
  // never-ready article are used up.
  if (firstAttemptsUsedUp(content)) return false;
  if (content.analysisStatus === 'failed') return presentAnalysisError(content, { ignoreCap: true }).analysisRetryFree === true;
  const bound = content.analysisRetryFreeInputs;
  if (content.analysisDegraded && bound && sameAnalysisInputs(analysisInputsOf(content), bound)) return true;
  // Lazy: aiSearchRescore reads termPhraseGate, which reads this module.
  return content.analysisStatus === 'ready' && require('./aiSearchRescore').legacyAiSearchMissing(content);
}

/**
 * Is a FREE retry available right now? A due retry (retryFreeDue) while the
 * G7 cap of 3 per 24 hours is not reached.
 */
function retryFreeAvailable(content, now = Date.now()) {
  return retryFreeDue(content) && !freeRetryCapReached(content, now);
}

/** QA R9 item 2 (G7): a free retry is due but today's free retries are used up. */
function freeRetriesUsedUp(content, now = Date.now()) {
  return retryFreeDue(content) && freeRetryCapReached(content, now);
}

module.exports = {
  ANALYSIS_ERROR_CODES: CODES,
  FREE_PREFIX,
  IN_PROGRESS,
  INPUTS_CHANGED_MESSAGE,
  FREE_RETRY_CAP,
  FREE_RETRY_WINDOW_MS,
  FREE_RETRIES_USED_UP_MESSAGE,
  FREE_RETRY_LIFETIME_CAP,
  FREE_RETRIES_LIFETIME_USED_UP_MESSAGE,
  FIRST_ATTEMPT_CAP,
  FIRST_ATTEMPTS_USED_UP_MESSAGE,
  freeRetryLifetimeUsed,
  freeRetryLifetimeInc,
  firstAttemptsUsedUp,
  firstAttemptCapFilter,
  classifyAnalysisFailure,
  failureFields,
  presentAnalysisError,
  analysisInputsOf,
  sameAnalysisInputs,
  retryFreeAvailable,
  freeRetriesUsed,
  freeRetriesUsedUp,
  freeRetryCapFilter,
  freeRetryLogPush,
};
