'use strict';

/**
 * Live credential probe for GET /health (QA B35 / health).
 *
 * `config.openRouterKeyConfigured` says a key is PRESENT. A rotated or
 * revoked key is still present, which is how Content Audit and Writing
 * Quality failed for four days while /health looked fine. This asks the
 * provider whether the key WORKS, mirroring the writing engine's probe
 * (writing-engine/cmd/server/credentials.go).
 *
 * - Free: GET https://openrouter.ai/api/v1/key costs nothing.
 * - Cached (5 minutes) and refreshed in the background. Reading the status
 *   never waits on the provider, so /health cannot be slowed or failed by it.
 * - Skipped under test and when no key is set.
 * - Never logs or returns key material, only a verdict and a time.
 *
 * Verdicts: ok | invalid | limit_reached | unreachable | unchecked | missing.
 */

const { openRouterKey } = require('./openRouter');

const OPENROUTER_KEY_URL = 'https://openrouter.ai/api/v1/key';
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 10 * 1000;

function underTest() {
  return process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
}

/** One probe. Returns { status, reason }. Never throws. */
async function probeOpenRouterKey(apiKey, fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS) {
  let res;
  try {
    res = await fetchImpl(OPENROUTER_KEY_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      // Never follow a redirect with the key attached.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    return { status: 'unreachable', reason: `network error: ${e?.name || 'Error'}` };
  }
  if (res.status === 200) {
    // A 200 alone is not enough: a proxy or challenge page also answers 200.
    // Require the shape OpenRouter returns: {"data":{...}}.
    let body = null;
    try { body = await res.json(); } catch { /* not JSON */ }
    if (!body || typeof body !== 'object' || body.data == null) {
      return { status: 'unreachable', reason: '200 but not a key response' };
    }
    // A key over its own spend limit is still accepted here, while every
    // completion made with it answers 403 "Key limit exceeded".
    const { limit, usage, limit_remaining: remaining } = body.data;
    const left = typeof remaining === 'number' ? remaining
      : (typeof limit === 'number' && typeof usage === 'number' ? limit - usage : null);
    if (left !== null && left <= 0) return { status: 'limit_reached', reason: 'the key is valid but its spend limit is used up' };
    return { status: 'ok', reason: 'provider accepted the key' };
  }
  if (res.status === 401 || res.status === 403) {
    return { status: 'invalid', reason: `provider returned ${res.status}` };
  }
  // 429, 5xx, anything else: the provider is unhappy but has not said the
  // key is bad. Calling it invalid would send someone rotating a good key.
  return { status: 'unreachable', reason: `provider returned ${res.status}` };
}

function createCredentialProbe({
  name = 'OPENROUTER_API_KEY',
  getKey = openRouterKey,
  fetchImpl,
  now = () => Date.now(),
  ttlMs = DEFAULT_TTL_MS,
  enabled = () => !underTest(),
  log = console,
  // QA R9 item 2: every verdict goes to the ops alert (invalid, limit_reached
  // open backend.openrouter.probe, ok closes it). Never the real-call alert:
  // the key check can pass while completions still fail.
  onVerdict = (status) => {
    try { void require('./opsAlert').noteBackendProbe(status); } catch { /* alerts are best effort */ }
  },
} = {}) {
  let state = { status: 'unchecked', checkedAt: null };
  let inflight = null;
  let stale = true;

  const hasKey = () => {
    const k = getKey();
    return typeof k === 'string' && k.trim() !== '';
  };

  function refresh() {
    if (inflight) return inflight;
    const key = getKey().trim();
    inflight = (async () => {
      const { status, reason } = await probeOpenRouterKey(key, fetchImpl || fetch);
      const prev = state.status;
      state = { status, checkedAt: new Date(now()).toISOString() };
      stale = false;
      if (status !== prev) {
        if (status === 'ok') log.log(`[credentials] ${name} accepted by the provider`);
        else if (status === 'invalid') log.error(`[credentials] ERROR: the provider REJECTED ${name} (${reason}). Content Audit, Writing Quality and the AI Tracker analyzer will fail until it is replaced.`);
        else if (status === 'limit_reached') log.error(`[credentials] ERROR: ${name} is accepted, but ${reason}. Content Audit, Writing Quality and the AI Tracker analyzer will fail until the limit is raised or the key is replaced.`);
        else log.warn(`[credentials] could not validate ${name}: ${reason}. This says nothing about the key itself.`);
      }
      // QA R9 item 2: after every check, not only on a change, so a key that
      // stays refused is re-announced (the alert throttles repeats).
      onVerdict(status);
    })().catch(() => { /* probeOpenRouterKey never throws; belt and braces */ })
      .finally(() => { inflight = null; });
    return inflight;
  }

  /**
   * Cached verdict. Starts a background refresh when the cache is old; the
   * caller is never made to wait for it.
   */
  function getStatus() {
    // No refresh runs for a missing key, so the ops check (services/opsAlertChecks)
    // raises that one itself.
    if (!hasKey()) return { status: 'missing', checkedAt: null };
    if (!enabled()) return { status: 'unchecked', checkedAt: null };
    const age = state.checkedAt ? now() - Date.parse(state.checkedAt) : Infinity;
    if (stale || age >= ttlMs) void refresh();
    return { ...state };
  }

  /** A provider 401/403 was just seen on a real call: re-check now. */
  function markSuspect() {
    stale = true;
    if (hasKey() && enabled()) void refresh();
  }

  return { getStatus, markSuspect, _settle: () => inflight || Promise.resolve() };
}

const openRouterProbe = createCredentialProbe();

/** Shape for /health: validity reported separately from presence. */
function credentialStatus() {
  return { openRouterKey: openRouterProbe.getStatus() };
}

module.exports = {
  createCredentialProbe,
  probeOpenRouterKey,
  credentialStatus,
  openRouterProbe,
  OPENROUTER_KEY_URL,
};
