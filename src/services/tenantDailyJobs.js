/**
 * Daily tenant jobs wired by src/index.js (wl-fix SPEC.md C3, C4, LIFE-5,
 * LIFE-12). Kept out of index.js so the order and the isolation of each step
 * can be tested without booting the server.
 *
 *  - runDomainRechecks()  03:00 UTC: domainService.recheckDomains (C3: D23
 *                         strikes, D24 stale-claim purge, DOM-7 retries) then
 *                         emailIdentityService.recheckEmailDomains (C4).
 *  - runLifecycleDaily()  03:15 UTC: lifecycleService.reconcileMismatched
 *                         (LIFE-5, must run BEFORE the suspension sweep so a
 *                         lost reconcile is fixed first), runDueSuspensions,
 *                         then runPrePurgeNotices (LIFE-12).
 *
 * Every step runs in its own try: one failing step never starves the next.
 * Flags dark (R4-10): the domain re-check still runs its housekeeping and
 * status checks on whatever rows exist (stale-claim purge, Cloudflare delete
 * retries, orphan cleanup, strikes and recovery) so state is accurate when
 * customDomains is turned back on, but it emails no owner while the flag is
 * dark. The sender-domain re-check runs whenever Brevo is configured. With
 * the flags dark no Domain or sender-domain rows can be created, so both
 * scan empty collections in production. The lifecycle steps self-gate.
 * Services are reached through their module objects so tests can stub them.
 */

const domainService = require('./domainService');
const emailIdentityService = require('./emailIdentityService');
const lifecycleService = require('./lifecycleService');

async function _step(label, fn, log) {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    log.error(`[cron] ${label} error:`, err.message);
    return { ok: false, error: err };
  }
}

/** 03:00 UTC: tenant custom domains, then sender domains. Never throws. */
async function runDomainRechecks({ log = console } = {}) {
  const domains = await _step('tenant domain re-check', () => domainService.recheckDomains(), log);
  const r = domains.value;
  if (r && (r.checked || r.purged || r.removed || r.orphansRemoved)) {
    log.log(
      `[cron] tenant domains: checked ${r.checked}, demoted ${r.demoted}, recovered ${r.recovered}, ` +
        `activated ${r.activated}, purged ${r.purged} stale claim(s), removed ${r.removed}, ` +
        `orphans removed ${r.orphansRemoved || 0}, errors ${r.errors}`
    );
  }

  const senders = await _step('sender domain re-check', () => emailIdentityService.recheckEmailDomains(), log);
  const e = senders.value;
  if (e && e.checked) log.log(`[cron] sender domains: checked ${e.checked}`);

  return { domains, senders };
}

/** 03:15 UTC: reconcile, suspend, then pre-purge notices. Never throws. */
async function runLifecycleDaily({ log = console, now = new Date() } = {}) {
  const reconcile = await _step('lifecycle reconcile sweep', () => lifecycleService.reconcileMismatched(), log);
  if (reconcile.value?.checked > 0) {
    log.log(`[cron] lifecycle: reconciled ${reconcile.value.checked} org(s)`);
  }

  const suspensions = await _step('lifecycle suspension scheduler', () => lifecycleService.runDueSuspensions(now), log);
  if (suspensions.value?.due > 0) {
    log.log(
      `[cron] lifecycle: suspended ${suspensions.value.suspended}/${suspensions.value.due} agency org(s) past grace`
    );
  }

  const notices = await _step('lifecycle pre-purge notices', () => lifecycleService.runPrePurgeNotices(now), log);
  if (notices.value?.notified > 0) {
    log.log(`[cron] lifecycle: sent ${notices.value.notified} pre-purge notice(s)`);
  }

  return { reconcile, suspensions, notices };
}

module.exports = { runDomainRechecks, runLifecycleDaily };
