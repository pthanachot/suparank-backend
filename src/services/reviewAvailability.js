'use strict';

/**
 * QA R11 C1: can the review model (Content Audit, Writing Quality) run now?
 *
 * The backend OpenRouter key was refused in production for several QA rounds.
 * Every Run click still went to the provider and came back as the same 503
 * llm_auth, and the panels only learned that after the click. This module
 * remembers such a refusal for this process, so:
 *   - GET .../review-status (reviewStatusController) tells the panels on load
 *     that Run will fail, without any paid call,
 *   - POST .../audit and .../writing-quality answer the same 503 llm_auth at
 *     once, without calling the model (and never charge).
 *
 * What counts as "down":
 *   - the key is missing or malformed (keyDefect): no call can be made at all,
 *   - a real call with this key was refused as llm_auth (401, 402, 403) less
 *     than `ttlMs` ago (10 minutes). A moderation refusal of one text
 *     (input_flagged) says nothing about the key and is not remembered.
 *   - the free key check (credentialProbe, GET /api/v1/key, same host and
 *     same key as the reviews) last read `invalid` (the provider answered 401
 *     or 403 to the key itself) or `limit_reached`. Every completion fails
 *     then. This is what keeps Run off on page load after the 10 minutes, on
 *     a fresh process and on a replica that saw no refusal: production read
 *     `invalid` for days while every click still went to the provider.
 *
 * What ends it:
 *   - a successful call with this key (an audit, or the AI Tracker analyzer,
 *     which uses the same key and models). It also outranks a key check
 *     verdict read before it.
 *   - the TTL ends the refusal memory: the next Run goes to the provider
 *     again, unless the key check still reads invalid. A refusal there starts
 *     a new window. A refused call is free.
 *   - the free key check reading ok after the refusal, for the causes that
 *     check can judge (a rejected key, a key over its spend limit). It cannot
 *     judge no credit, access denied or an edge page: it passes while those
 *     calls still fail. The check refreshes itself every 5 minutes while it is
 *     read (this status read, /health, the 15 minute ops check), so a key
 *     fixed at the provider turns the reviews back on without a restart.
 *   - a restart (replacing the key in Railway redeploys the service).
 *
 * Per process on purpose: no database round trip on a status read. Each
 * process runs its own key check, so a replica that saw no refusal still
 * knows a rejected key.
 *
 * This is also the one place a review call reports its outcome: the probe
 * re-check and the ops alert (opsAlert) hang off noteFailure / noteSuccess,
 * so the callers do not repeat those three hooks.
 *
 * Memory is off under test (like opsAlert and credentialProbe); tests build
 * their own instance with createReviewAvailability. The hooks still run.
 * Never throws. Never holds or logs key material.
 */

const { keyDefect } = require('./openRouter');

const DEFAULT_TTL_MS = 10 * 60 * 1000;
// llm_auth causes the free key check can judge. Its later 'ok' ends the window.
const PROBE_JUDGED = new Set(['key_not_sent', 'key_rejected', 'key_limit_reached']);
// Key check verdicts every completion with this key fails on, on their own.
// 'unreachable' (429, 5xx, a network error) says nothing about the key.
const PROBE_DOWN = new Set(['invalid', 'limit_reached']);
// An llm_auth cause about one text, not about the key.
const NOT_THE_KEY = new Set(['input_flagged']);

function underTest() {
  return process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
}

/** 'key_missing (the variable ...)' reads key_missing. */
function causeCode(cause) {
  return String(cause == null ? '' : cause).trim().split(/\s/)[0].slice(0, 60);
}

const iso = (ms) => new Date(ms).toISOString();

const defaultHooks = {
  // A refused key or account is the health probe's business too: re-check it
  // now (free). Then the ops alert (QA R9 item 2).
  failure(failure) {
    try { require('./credentialProbe').openRouterProbe.markSuspect(); } catch { /* health is best effort */ }
    try { void require('./opsAlert').noteBackendCallFailure(failure.cause, failure.line); } catch { /* alerts are best effort */ }
  },
  // No usable key: nothing to probe, the alert carries the defect.
  keyDefect(defect, detail) {
    try { void require('./opsAlert').noteBackendCallFailure(defect, detail); } catch { /* alerts are best effort */ }
  },
  // A completed call closes the call alert (the key check alone can pass
  // while completions still fail).
  success() {
    try { void require('./opsAlert').noteBackendCallSuccess(); } catch { /* alerts are best effort */ }
  },
};

/**
 * Everything is injectable for tests: `now`, `ttlMs`, `enabled` (the memory),
 * `getKeyDefect`, `probeStatus` (the cached key check verdict), `hooks`, `log`.
 */
function createReviewAvailability({
  now = () => Date.now(),
  ttlMs = DEFAULT_TTL_MS,
  enabled = () => !underTest(),
  getKeyDefect = keyDefect,
  probeStatus = () => require('./credentialProbe').openRouterProbe.getStatus(),
  hooks = defaultHooks,
  log = console,
} = {}) {
  let down = null; // { cause, at, until } of the last remembered refusal
  let lastSuccessAt = null; // epoch ms of the last call with the key that completed

  function forget(why) {
    if (!down) return;
    log.log(`[review-availability] the remembered refusal ended: ${why}. Content Audit and Writing Quality call the model again unless the key check rejects the key.`);
    down = null;
  }

  /**
   * A real call with the backend key was refused. `failure` is what
   * openRouter.readUpstreamFailure / explainProviderError answered:
   * { code, cause, line }. Only llm_auth is about the key.
   */
  function noteFailure(failure) {
    try {
      if (!failure || failure.code !== 'llm_auth') return;
      hooks.failure(failure);
      const cause = causeCode(failure.cause) || 'unknown';
      if (NOT_THE_KEY.has(cause) || !enabled()) return;
      const at = now();
      if (!down) log.warn(`[review-availability] DOWN cause=${cause}: Content Audit and Writing Quality answer llm_auth without a model call until ${iso(at + ttlMs)} or a call with the key succeeds`);
      down = { cause, at, until: at + ttlMs };
    } catch { /* availability is best effort */ }
  }

  /** The key is missing or malformed: no call was made. */
  function noteKeyDefect(defect, detail) {
    try { hooks.keyDefect(defect, detail); } catch { /* alerts are best effort */ }
  }

  /** A call with the backend key completed. */
  function noteSuccess() {
    try {
      lastSuccessAt = now();
      hooks.success();
      forget('a call with the backend key succeeded');
    } catch { /* availability is best effort */ }
  }

  /**
   * What blocks a call now, or null.
   * Returns { cause, until }: until is epoch ms when the refusal memory ends,
   * or null when it lasts until the key check accepts the key.
   */
  function blocker() {
    try {
      if (!enabled()) return null;
      if (down && now() >= down.until) {
        forget(`the ${Math.round(ttlMs / 60000)} minute window after the refusal ended`);
      }
      const probe = probeStatus() || {};
      const checkedAt = probe.checkedAt ? Date.parse(probe.checkedAt) : NaN;
      if (down) {
        if (!(PROBE_JUDGED.has(down.cause) && probe.status === 'ok' && checkedAt > down.at)) {
          return { cause: down.cause, until: down.until };
        }
        forget('the key check accepts the key again');
      }
      // The key check alone: a rejected key or a used-up spend limit fails
      // every call, with or without a refusal seen by this process. A call
      // that completed after the verdict outranks it.
      if (PROBE_DOWN.has(probe.status) && Number.isFinite(checkedAt)
        && (lastSuccessAt == null || checkedAt > lastSuccessAt)) {
        return { cause: `key_check_${probe.status}`, until: null };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * For GET .../review-status. No paid call, no key material.
   * { available: true } or
   * { available: false, code: 'llm_auth', message, retryable: false, checkAgainAt }
   * checkAgainAt (ISO) is when a Run goes to the model again, or null when
   * it lasts until the key is fixed (no usable key, or the key check rejects
   * it).
   */
  function status() {
    let reason = null;
    let until = null;
    const defect = getKeyDefect();
    if (defect) {
      reason = causeCode(defect);
    } else {
      const b = blocker();
      if (b) { reason = b.cause; until = b.until; }
    }
    if (!reason) return { available: true };
    const copy = require('./clientPresenter').ERROR_COPY.llm_auth;
    return {
      available: false,
      code: 'llm_auth',
      message: copy.message,
      retryable: copy.retryable,
      checkAgainAt: until ? iso(until) : null,
    };
  }

  return { noteFailure, noteKeyDefect, noteSuccess, blocker, status, _reset: () => { down = null; lastSuccessAt = null; } };
}

const defaultInstance = createReviewAvailability();

module.exports = {
  ...defaultInstance,
  createReviewAvailability,
  DEFAULT_TTL_MS,
};
