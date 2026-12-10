/**
 * wl-fix lane BE-DOM (integration round): the daily tenant cron jobs
 * (src/services/tenantDailyJobs.js) and their wiring in src/index.js.
 *
 *   C3   domainService.recheckDomains at 03:00 UTC
 *   C4   emailIdentityService.recheckEmailDomains at 03:00 UTC
 *   LIFE-5  lifecycleService.reconcileMismatched BEFORE runDueSuspensions (03:15)
 *   LIFE-12 lifecycleService.runPrePurgeNotices daily
 *   tracker cron passes no user to executeScan (D1, credit routing)
 *
 * In-process stubs only.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const domainService = require('../src/services/domainService');
const emailIdentityService = require('../src/services/emailIdentityService');
const lifecycleService = require('../src/services/lifecycleService');
const jobs = require('../src/services/tenantDailyJobs');

const ORIGINALS = {
  recheckDomains: domainService.recheckDomains,
  recheckEmailDomains: emailIdentityService.recheckEmailDomains,
  reconcileMismatched: lifecycleService.reconcileMismatched,
  runDueSuspensions: lifecycleService.runDueSuspensions,
  runPrePurgeNotices: lifecycleService.runPrePurgeNotices,
};

let order;
let log;

function quietLog() {
  const out = { lines: [], errors: [] };
  out.log = (...a) => out.lines.push(a.join(' '));
  out.error = (...a) => out.errors.push(a.join(' '));
  return out;
}

beforeEach(() => {
  order = [];
  log = quietLog();
  domainService.recheckDomains = async () => {
    order.push('domains');
    return { checked: 2, purged: 1, removed: 0, demoted: 0, recovered: 1, activated: 0, errors: 0, orphansRemoved: 0 };
  };
  emailIdentityService.recheckEmailDomains = async () => {
    order.push('senders');
    return { checked: 3 };
  };
  lifecycleService.reconcileMismatched = async () => {
    order.push('reconcile');
    return { checked: 1 };
  };
  lifecycleService.runDueSuspensions = async () => {
    order.push('suspend');
    return { suspended: 1, due: 1 };
  };
  lifecycleService.runPrePurgeNotices = async () => {
    order.push('notices');
    return { notified: 1, due: 1 };
  };
});

afterEach(() => {
  domainService.recheckDomains = ORIGINALS.recheckDomains;
  emailIdentityService.recheckEmailDomains = ORIGINALS.recheckEmailDomains;
  lifecycleService.reconcileMismatched = ORIGINALS.reconcileMismatched;
  lifecycleService.runDueSuspensions = ORIGINALS.runDueSuspensions;
  lifecycleService.runPrePurgeNotices = ORIGINALS.runPrePurgeNotices;
});

describe('runDomainRechecks (C3 + C4)', () => {
  it('runs the tenant domain re-check, then the sender domain re-check', async () => {
    const r = await jobs.runDomainRechecks({ log });
    assert.deepEqual(order, ['domains', 'senders']);
    assert.equal(r.domains.ok, true);
    assert.equal(r.senders.ok, true);
    assert.ok(log.lines.some((l) => /tenant domains: checked 2/.test(l)));
    assert.ok(log.lines.some((l) => /sender domains: checked 3/.test(l)));
  });

  it('a failing domain re-check does not starve the sender re-check, and nothing throws', async () => {
    domainService.recheckDomains = async () => {
      order.push('domains');
      throw new Error('boom');
    };
    const r = await jobs.runDomainRechecks({ log });
    assert.deepEqual(order, ['domains', 'senders']);
    assert.equal(r.domains.ok, false);
    assert.equal(r.senders.ok, true);
    assert.ok(log.errors.some((l) => /tenant domain re-check error/.test(l)));
  });

  it('a failing sender re-check is logged, not thrown', async () => {
    emailIdentityService.recheckEmailDomains = async () => {
      throw new Error('brevo down');
    };
    const r = await jobs.runDomainRechecks({ log });
    assert.equal(r.senders.ok, false);
    assert.ok(log.errors.some((l) => /sender domain re-check error/.test(l)));
  });
});

describe('runLifecycleDaily (LIFE-5, LIFE-12)', () => {
  it('reconciles BEFORE the suspension sweep, then sends pre-purge notices', async () => {
    const now = new Date('2026-12-11T03:15:00Z');
    const seen = {};
    lifecycleService.runDueSuspensions = async (at) => {
      order.push('suspend');
      seen.suspendAt = at;
      return { suspended: 0, due: 0 };
    };
    lifecycleService.runPrePurgeNotices = async (at) => {
      order.push('notices');
      seen.noticeAt = at;
      return { notified: 0 };
    };
    await jobs.runLifecycleDaily({ log, now });
    assert.deepEqual(order, ['reconcile', 'suspend', 'notices']);
    assert.equal(seen.suspendAt, now);
    assert.equal(seen.noticeAt, now);
  });

  it('a failing reconcile still runs the suspension sweep and the notices', async () => {
    lifecycleService.reconcileMismatched = async () => {
      order.push('reconcile');
      throw new Error('db blip');
    };
    lifecycleService.runDueSuspensions = async () => {
      order.push('suspend');
      throw new Error('db blip');
    };
    const r = await jobs.runLifecycleDaily({ log });
    assert.deepEqual(order, ['reconcile', 'suspend', 'notices']);
    assert.equal(r.reconcile.ok, false);
    assert.equal(r.suspensions.ok, false);
    assert.equal(r.notices.ok, true);
    assert.equal(log.errors.length, 2);
  });

  it('with the flags dark every step is a quiet no-op (real lifecycleService gates)', async () => {
    lifecycleService.reconcileMismatched = ORIGINALS.reconcileMismatched;
    lifecycleService.runDueSuspensions = ORIGINALS.runDueSuspensions;
    lifecycleService.runPrePurgeNotices = ORIGINALS.runPrePurgeNotices;
    const flagService = require('../src/services/flagService');
    const realLive = flagService.isFlagLive;
    flagService.isFlagLive = async () => false;
    try {
      const r = await jobs.runLifecycleDaily({ log });
      assert.equal(r.reconcile.value.skipped, 'dark');
      assert.equal(r.suspensions.value.skipped, 'dark');
      assert.equal(r.notices.value.skipped, 'dark');
      assert.equal(log.lines.length, 0);
      assert.equal(log.errors.length, 0);
    } finally {
      flagService.isFlagLive = realLive;
    }
  });
});

describe('src/index.js cron wiring', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');

  function blockAfter(marker) {
    const start = src.indexOf(marker);
    assert.ok(start > 0, `${marker} found`);
    return src.slice(start, src.indexOf('}, { timezone', start));
  }

  it('03:00 UTC runs the domain and sender re-checks', () => {
    const i = src.indexOf('tenantDailyJobs.runDomainRechecks()');
    assert.ok(i > 0);
    const schedule = src.lastIndexOf('cron.schedule(', i);
    assert.match(src.slice(schedule, i), /cron\.schedule\(cronSchedule,/);
    assert.match(src, /const cronSchedule = '0 3 \* \* \*'/);
    assert.match(src.slice(i, i + 400), /timezone: 'Etc\/UTC'/);
  });

  it('03:15 UTC runs the lifecycle job (reconcile, suspensions, notices) once', () => {
    const block = blockAfter("cron.schedule('15 3 * * *'");
    assert.match(block, /tenantDailyJobs\.runLifecycleDaily\(\)/);
    assert.doesNotMatch(src, /lifecycleServiceForCron\.runDueSuspensions/);
    assert.equal((src.match(/runLifecycleDaily\(/g) || []).length, 1);
  });

  it('the tracker cron passes no user to executeScan (D1: Workspace.userId is not an authority)', () => {
    assert.match(src, /executeScan\(tracker\._id, null, \{ trigger: 'cron' \}\)/);
    assert.doesNotMatch(src, /ws\?\.userId/);
  });
});
