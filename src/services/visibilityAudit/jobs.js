/**
 * AI Audits background work, wired by src/index.js. Kept out of index.js so
 * the isolation of each step can be tested without booting the server.
 *
 *  - boot()      after the database is up: audits a dead process left behind go
 *                back in the queue and the queue starts.
 *  - minute()    every minute: (1) stopped audits are requeued or failed, then
 *                the queue is pumped (this also picks up what waited for its
 *                time); (2) money of ended audits that was not closed
 *                (allowance.reconcile); (3) lost side effects, email retries
 *                and the webhook queue (events.sweep, which drains it).
 *  - daily()     04:35 UTC: retention, and the sender hashes of the form.
 *  - shutdown()  first thing on SIGTERM: this process claims nothing more and
 *                gives its running audits back, so the next one goes on with
 *                the answers that are already saved.
 *
 * Nothing here throws. A failing or slow step never holds up another one: each
 * has its own running flag, and a step still busy from the last minute is left
 * out this time. Every replica runs all of it; safety comes from the fenced
 * writes of each service.
 */
const mongoose = require('mongoose');

const LOG = '[visibility-audit]';

const defaults = () => ({
  queue: () => require('./queue'),
  allowance: () => require('./allowance'),
  events: () => require('./events'),
  retention: () => require('./retention'),
  createAudit: () => require('./createAudit'),
  ready: () => mongoose.connection.readyState === 1,
  log: console,
});
let deps = defaults();

const busy = new Set();

async function step(name, fn) {
  if (busy.has(name)) return undefined;
  busy.add(name);
  try {
    return await fn();
  } catch (e) {
    deps.log.error(`${LOG} ${name} failed:`, e && e.message);
    return undefined;
  } finally {
    busy.delete(name);
  }
}

function boot() {
  return step('boot recovery', () => deps.queue().recoverOnBoot());
}

async function minute() {
  if (!deps.ready()) return;
  await Promise.all([
    // Separate steps: when the sweep fails, waiting audits still start.
    step('stale sweep', () => deps.queue().sweepStale()).then(() => step('queue pump', () => deps.queue().pump())),
    step('funding reconcile', async () => {
      const r = await deps.allowance().reconcile();
      if (r && (r.settled || r.released)) {
        deps.log.log(`${LOG} closed the funding of ended audits: ${r.settled} settled, ${r.released} given back`);
      }
    }),
    step('side effects', () => deps.events().sweep()),
  ]);
}

async function daily({ now = new Date() } = {}) {
  if (!deps.ready()) return;
  await step('retention', async () => {
    const r = await deps.retention().run({ now });
    if (r.leads || r.audits || r.answers) {
      deps.log.log(`${LOG} retention: ${r.leads} lead(s) with ${r.audits} audit(s) removed, raw answers of ${r.answers} audit(s) removed`);
    }
  });
  await step('sender hashes', () => deps.createAudit().forgetSenders({ now }));
}

async function shutdown({ timeoutMs = 5000 } = {}) {
  let timer = null;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => {
      deps.log.error(`${LOG} shutdown release took longer than ${timeoutMs} ms; the stale sweep of the next process takes over`);
      resolve();
    }, timeoutMs);
  });
  await Promise.race([step('shutdown release', () => deps.queue().stop()), late]);
  clearTimeout(timer);
}

module.exports = {
  boot,
  minute,
  daily,
  shutdown,
  __test: {
    setDeps: (over) => { deps = { ...defaults(), ...over }; },
    resetDeps: () => { deps = defaults(); busy.clear(); },
  },
};
