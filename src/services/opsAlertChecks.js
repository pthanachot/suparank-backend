'use strict';

/**
 * QA R9 item 2: the scheduled half of the ops alerts (services/opsAlert).
 * The key checks used to run only when someone read /health, so a broken key
 * with no traffic said nothing. Every 15 minutes:
 *   - the backend OpenRouter key check is read (a stale verdict refreshes in
 *     the background, and credentialProbe hands each verdict to the alert).
 *     A missing key is raised here: no check runs without a key.
 *   - the SEO engine's /api/health is read. Its own OpenRouter key check
 *     (credentialChecks.openrouter) opens or closes seo-engine.openrouter.probe.
 *     That key is the fallback for AI Search phrases, which the backend key
 *     does not cover. An engine that cannot be reached says nothing about it.
 * Both checks are free (no completion is made). Never throws.
 */

const CHECK_SCHEDULE = '*/15 * * * *';
const ENGINE_HEALTH_TIMEOUT_MS = 10 * 1000;

async function runOpsChecks({
  probe = () => require('./credentialProbe').openRouterProbe,
  engineFetch = (...a) => require('./analysisEngine').engineFetch(...a),
  alerts = () => require('./opsAlert'),
  log = console,
} = {}) {
  try {
    const st = probe().getStatus();
    if (st && st.status === 'missing') await alerts().noteBackendProbe('missing');
  } catch (e) {
    log.error(`[ops-check] backend key check failed (non-fatal): ${e && e.message}`);
  }
  try {
    const res = await engineFetch('/api/health', { method: 'GET', timeoutMs: ENGINE_HEALTH_TIMEOUT_MS });
    if (res && res.ok) {
      const body = await res.json().catch(() => null);
      const status = body && body.credentialChecks && body.credentialChecks.openrouter
        ? body.credentialChecks.openrouter.status
        : null;
      if (status) await alerts().noteSeoEngineProbe(status);
    }
  } catch {
    // Unreachable or slow: not a verdict on the key.
  }
}

/** Register the 15-minute check on node-cron. */
function scheduleOpsChecks(cron, opts = {}) {
  return cron.schedule(CHECK_SCHEDULE, () => {
    runOpsChecks(opts).catch((e) => console.error('[ops-check] error:', e && e.message));
  }, { timezone: 'Etc/UTC' });
}

module.exports = { runOpsChecks, scheduleOpsChecks, CHECK_SCHEDULE };
