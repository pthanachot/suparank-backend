/**
 * Report Builder v2: the monthly report email job, unit level (no database).
 * The 1st-of-month runMonthlyReports was replaced by an hourly tick();
 * reportDelivery.test.js drives the whole state machine against a real
 * MongoDB. This file pins the pure rules and the tick's orchestration with
 * stubbed seams:
 *
 *  - timing: review the day before the send day, same hour, expiry 14 days
 *    after, the month after the period (December -> January);
 *  - Search Console completeness (last day + 3 days lag) and stale
 *    snapshots; what counts as "no data";
 *  - the approval binding comparison; the delivery status from its rows;
 *  - the next send the panel shows (open, legacy, catch-up, next month);
 *  - tick(): every phase runs in order, one failing phase never stops the
 *    others, the tick never throws; the paid-org scope query shape; nothing
 *    is due before the 3rd.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');

// These suites model months from 2026; open the launch cutoff (default 2026-12) for them.
process.env.REPORT_EMAIL_FIRST_PERIOD = process.env.REPORT_EMAIL_FIRST_PERIOD || '2000-01';
const assert = require('node:assert/strict');

const Subscription = require('../src/models/Subscription');
const job = require('../src/services/monthlyReportService');
const reportEmailService = require('../src/services/reportEmailService');

const DEFAULTS = reportEmailService.SCHEDULE_DEFAULTS;
const iso = (d) => d.toISOString();

describe('deliveryTiming', () => {
  it('default schedule: review Dec 3 13:00, send Dec 4 13:00, expire Dec 18 13:00 (UTC)', () => {
    const t = job.deliveryTiming('2026-11', DEFAULTS);
    assert.equal(iso(t.reviewAt), '2026-12-03T13:00:00.000Z');
    assert.equal(iso(t.sendAt), '2026-12-04T13:00:00.000Z');
    assert.equal(iso(t.expireAt), '2026-12-18T13:00:00.000Z');
  });

  it('December is sent in January of the next year; day 28 expires in the following month', () => {
    const t = job.deliveryTiming('2026-12', { ...DEFAULTS, sendDay: 28, sendHourUtc: 7 });
    assert.equal(iso(t.reviewAt), '2027-01-27T07:00:00.000Z');
    assert.equal(iso(t.sendAt), '2027-01-28T07:00:00.000Z');
    assert.equal(iso(t.expireAt), '2027-02-11T07:00:00.000Z');
  });

  it('February periods send in March', () => {
    assert.equal(iso(job.deliveryTiming('2027-02', DEFAULTS).sendAt), '2027-03-04T13:00:00.000Z');
  });
});

describe('Search Console completeness and stale snapshots', () => {
  it("the period's last day, leap years included", () => {
    assert.equal(job.lastDayOfPeriod('2026-11'), '2026-11-30');
    assert.equal(job.lastDayOfPeriod('2028-02'), '2028-02-29');
    assert.equal(job.lastDayOfPeriod('2026-12'), '2026-12-31');
  });

  it('complete 3 days after the last day (the gscService lag)', () => {
    assert.equal(iso(job.periodCompleteAt('2026-11')), '2026-12-03T00:00:00.000Z');
    assert.equal(job.GSC_DATA_LAG_DAYS, 3);
  });

  it('a snapshot generated before that is stale; after it, or missing, as expected', () => {
    assert.equal(job.isSnapshotStale({ generatedAt: new Date('2026-12-01T03:30:00Z') }, '2026-11'), true, 'the old 1st-of-month run');
    assert.equal(job.isSnapshotStale({ generatedAt: new Date('2026-11-20T00:00:00Z') }, '2026-11'), true, 'mid-month');
    assert.equal(job.isSnapshotStale({ generatedAt: new Date('2026-12-03T00:00:00Z') }, '2026-11'), false);
    assert.equal(job.isSnapshotStale(null, '2026-11'), true);
    assert.equal(job.isSnapshotStale({}, '2026-11'), true);
  });
});

describe('snapshotHasData', () => {
  it('empty: nothing, null sections, zero content, a monitor without a scan', () => {
    assert.equal(job.snapshotHasData(null), false);
    assert.equal(job.snapshotHasData({}), false);
    assert.equal(job.snapshotHasData({ content: { total: 0, createdInPeriod: 0 }, tracker: null, gsc: null }), false);
    assert.equal(job.snapshotHasData({ content: null, tracker: { monitors: 1, scansInPeriod: 0, latest: null }, gsc: null }), false);
  });

  it('any content, Search Console numbers or an AI Search scan is data', () => {
    assert.equal(job.snapshotHasData({ content: { total: 1 } }), true);
    assert.equal(job.snapshotHasData({ gsc: { clicks: 0 } }), true);
    assert.equal(job.snapshotHasData({ tracker: { latest: { visibility: 10 } } }), true);
    assert.equal(job.snapshotHasData({ tracker: { scansInPeriod: 2 } }), true);
  });

  it('AI Visits: an AI crawler visit or a visitor sent by AI is data', () => {
    assert.equal(job.snapshotHasData({ aiVisits: { crawlerHits: 12, referralVisits: null } }), true);
    assert.equal(job.snapshotHasData({ aiVisits: { crawlerHits: null, referralVisits: 3 } }), true);
    assert.equal(job.snapshotHasData({ content: null, gsc: null, aiVisits: { crawlerHits: 1, referralVisits: 0 } }), true);
  });

  it('AI Visits: zero counts, unmeasured counts, a null section or a reason alone are not data', () => {
    assert.equal(job.snapshotHasData({ aiVisits: { crawlerHits: 0, referralVisits: 0 } }), false);
    assert.equal(job.snapshotHasData({ aiVisits: { crawlerHits: null, referralVisits: null } }), false);
    assert.equal(job.snapshotHasData({ aiVisits: null, aiVisitsReason: 'not_installed' }), false);
    assert.equal(job.snapshotHasData({ content: { total: 0, createdInPeriod: 0 }, aiVisits: { crawlerHits: 0, referralVisits: null } }), false);
  });
});

describe('bindingMatches', () => {
  const base = {
    snapshotGeneratedAt: new Date('2026-12-03T05:00:00Z'),
    commentaryHash: 'h1',
    designId: '65a1b2c3d4e5f6a7b8c9d0e1',
    designVersion: 3,
  };

  it('same snapshot time, note, design and version match (dates and strings compared by value)', () => {
    assert.equal(job.bindingMatches(base, { ...base, snapshotGeneratedAt: '2026-12-03T05:00:00.000Z' }), true);
    assert.equal(job.bindingMatches({ ...base, designId: null, designVersion: null }, { ...base, designId: null, designVersion: null }), true);
  });

  it('any change, or a missing binding, does not match', () => {
    assert.equal(job.bindingMatches(base, { ...base, snapshotGeneratedAt: new Date('2026-12-03T05:00:01Z') }), false);
    assert.equal(job.bindingMatches(base, { ...base, commentaryHash: 'h2' }), false);
    assert.equal(job.bindingMatches(base, { ...base, designId: null }), false);
    assert.equal(job.bindingMatches(base, { ...base, designVersion: 4 }), false);
    assert.equal(job.bindingMatches(null, base), false);
    assert.equal(job.bindingMatches(base, null), false);
  });
});

describe('settleStatus', () => {
  const rows = (...statuses) => statuses.map((status) => ({ status }));
  it('sent when every row is sent or skipped', () => {
    assert.equal(job.settleStatus(rows('sent', 'sent', 'skipped')), 'sent');
  });
  it('partially sent when some were sent and others failed or are uncertain', () => {
    assert.equal(job.settleStatus(rows('sent', 'failed')), 'partially_sent');
    assert.equal(job.settleStatus(rows('sent', 'uncertain')), 'partially_sent');
  });
  it('failed when nothing was sent', () => {
    assert.equal(job.settleStatus(rows('failed', 'uncertain')), 'failed');
  });
  it('skipped when every row was skipped, or there were none', () => {
    assert.equal(job.settleStatus(rows('skipped')), 'skipped');
    assert.equal(job.settleStatus([]), 'skipped');
  });
});

describe('nextTickAt and nextSendInfo', () => {
  it('the next :20 strictly after now', () => {
    assert.equal(iso(job.nextTickAt(new Date('2026-12-10T10:05:00Z'))), '2026-12-10T10:20:00.000Z');
    assert.equal(iso(job.nextTickAt(new Date('2026-12-10T10:20:00Z'))), '2026-12-10T11:20:00.000Z');
    assert.equal(iso(job.nextTickAt(new Date('2026-12-31T23:45:00Z'))), '2027-01-01T00:20:00.000Z');
  });

  const schedule = { ...DEFAULTS };
  it('before the send day: this month', () => {
    const r = job.nextSendInfo({ now: new Date('2026-12-02T00:00:00Z'), schedule });
    assert.deepEqual([r.nextPeriod, iso(r.nextSendAt)], ['2026-11', '2026-12-04T13:00:00.000Z']);
  });

  it('an open delivery: its send time, or the next tick once due', () => {
    const current = { period: '2026-11', status: 'approved', sendAt: new Date('2026-12-04T13:00:00Z') };
    let r = job.nextSendInfo({ now: new Date('2026-12-03T14:00:00Z'), schedule, current });
    assert.equal(iso(r.nextSendAt), '2026-12-04T13:00:00.000Z');
    r = job.nextSendInfo({ now: new Date('2026-12-05T08:30:00Z'), schedule, current: { ...current, status: 'ready_for_review' } });
    assert.equal(iso(r.nextSendAt), '2026-12-05T09:20:00.000Z');
  });

  it('a finished month, or one the old job sent: next month', () => {
    const now = new Date('2026-12-05T00:00:00Z');
    for (const args of [{ current: { period: '2026-11', status: 'sent' } }, { legacySent: true }]) {
      const r = job.nextSendInfo({ now, schedule, ...args });
      assert.deepEqual([r.nextPeriod, iso(r.nextSendAt)], ['2026-12', '2027-01-04T13:00:00.000Z']);
    }
  });

  it('due but not created (catch-up): the next tick; past expiry or turned off: next month', () => {
    let r = job.nextSendInfo({ now: new Date('2026-12-10T10:05:00Z'), schedule });
    assert.deepEqual([r.nextPeriod, iso(r.nextSendAt)], ['2026-11', '2026-12-10T10:20:00.000Z']);
    r = job.nextSendInfo({ now: new Date('2026-12-19T00:00:00Z'), schedule });
    assert.equal(r.nextPeriod, '2026-12');
    r = job.nextSendInfo({ now: new Date('2026-12-10T10:05:00Z'), schedule: { ...schedule, enabled: false } });
    assert.equal(r.nextPeriod, '2026-12');
  });
});

describe('late settings changes never reach back into a month (pure rules)', () => {
  const at = (s) => new Date(s);
  const sched = (row) => reportEmailService.effectiveSchedule(row);

  it('scheduleForPeriod: months before sendDayFrom.period keep the day and hour they had', () => {
    const s = sched({ sendDay: 5, sendDayFrom: { period: '2026-12', previousSendDay: 15, previousSendHourUtc: 9 } });
    assert.deepEqual([job.scheduleForPeriod(s, '2026-11').sendDay, job.scheduleForPeriod(s, '2026-11').sendHourUtc], [15, 9]);
    assert.equal(job.scheduleForPeriod(s, '2026-12').sendDay, 5);
    assert.equal(iso(job.periodTiming('2026-11', s).sendAt), '2026-12-15T09:00:00.000Z');
    assert.equal(iso(job.periodTiming('2026-12', s).sendAt), '2027-01-05T13:00:00.000Z');
    assert.equal(job.scheduleForPeriod(sched(null), '2026-11').sendDay, 4, 'no limit: the schedule as is');
  });

  it('scheduleTimingFields: a day change after the NEW review time keeps this month; in time it applies now', () => {
    const before = sched({ sendDay: 20 });
    const after = sched({ sendDay: 4 });
    assert.deepEqual(job.scheduleTimingFields({ before, after, now: at('2026-12-19T15:00:00Z') }), {
      sendDayFrom: { period: '2026-12', previousSendDay: 20, previousSendHourUtc: 13 },
    });
    // Dec 2: the 4th's review (Dec 3 13:00) is still ahead.
    assert.deepEqual(job.scheduleTimingFields({ before, after, now: at('2026-12-02T10:00:00Z') }), { sendDayFrom: null });
    // Exactly at the new review time counts as late.
    assert.equal(job.scheduleTimingFields({ before, after, now: at('2026-12-03T13:00:00Z') }).sendDayFrom.previousSendDay, 20);
    // Back to the day the month already keeps: no limit needed.
    const kept = sched({ sendDay: 4, sendDayFrom: { period: '2026-12', previousSendDay: 20, previousSendHourUtc: 13 } });
    assert.deepEqual(job.scheduleTimingFields({ before: kept, after: { ...kept, sendDay: 20 }, now: at('2026-12-19T16:00:00Z') }), { sendDayFrom: null });
    // A second late change keeps the day the month really has (20, not 4).
    assert.equal(job.scheduleTimingFields({ before: kept, after: { ...kept, sendDay: 10 }, now: at('2026-12-19T16:00:00Z') }).sendDayFrom.previousSendDay, 20);
    // No day change: nothing to store.
    assert.deepEqual(job.scheduleTimingFields({ before, after: sched({ sendDay: 20, ownerCopy: false }), now: at('2026-12-19T15:00:00Z') }), {});
  });

  it('scheduleTimingFields: emails turned on after the review time start next month', () => {
    const off = sched({ enabled: false, sendDay: 10 });
    const on = sched({ enabled: true, sendDay: 10 });
    assert.deepEqual(job.scheduleTimingFields({ before: off, after: on, now: at('2026-12-09T13:00:00Z') }), { enabledFromPeriod: '2026-12' });
    assert.deepEqual(job.scheduleTimingFields({ before: off, after: on, now: at('2026-12-09T12:59:00Z') }), { enabledFromPeriod: null });
    // Turned on together with a day still ahead: in time.
    assert.deepEqual(job.scheduleTimingFields({ before: off, after: sched({ enabled: true, sendDay: 20 }), now: at('2026-12-10T10:00:00Z') }), {
      sendDayFrom: null,
      enabledFromPeriod: null,
    });
    assert.deepEqual(job.scheduleTimingFields({ before: on, after: off, now: at('2026-12-10T10:00:00Z') }), {}, 'turning off stores nothing');
  });

  it('scheduleTimingFields: turning emails on keeps no day from while they were off and judges by the new day', () => {
    const now = at('2026-12-10T10:00:00Z');
    // Off on the 20th, turned on with the 8th: the 8th's review (Dec 7) has
    // passed, so November is not sent (never on the old 20th).
    assert.deepEqual(
      job.scheduleTimingFields({ before: sched({ enabled: false, sendDay: 20 }), after: sched({ enabled: true, sendDay: 8 }), now }),
      { sendDayFrom: null, enabledFromPeriod: '2026-12' }
    );
    // Off on the 4th (already past), turned on with the 20th: in time.
    assert.deepEqual(
      job.scheduleTimingFields({ before: sched({ enabled: false, sendDay: 4 }), after: sched({ enabled: true, sendDay: 20 }), now }),
      { sendDayFrom: null, enabledFromPeriod: null }
    );
    // Two saves: the day moved while off (kept day stored), then turned on.
    const movedWhileOff = sched({ enabled: false, sendDay: 8, sendDayFrom: { period: '2026-12', previousSendDay: 20, previousSendHourUtc: 13 } });
    assert.deepEqual(
      job.scheduleTimingFields({ before: movedWhileOff, after: { ...movedWhileOff, enabled: true }, now }),
      { sendDayFrom: null, enabledFromPeriod: '2026-12' }
    );
    // Off and on again while this month's email is still open: it keeps its
    // own times and still sends, so no limit.
    const off = sched({ enabled: false });
    const on = sched({ enabled: true });
    assert.deepEqual(job.scheduleTimingFields({ before: off, after: on, now, openDelivery: true }), { enabledFromPeriod: null });
    assert.deepEqual(job.scheduleTimingFields({ before: off, after: on, now }), { enabledFromPeriod: '2026-12' });
  });

  it('nextSendInfo follows both: the kept day, and next month when turned on late', () => {
    const kept = sched({ sendDay: 5, sendDayFrom: { period: '2026-12', previousSendDay: 15, previousSendHourUtc: 13 } });
    let r = job.nextSendInfo({ now: at('2026-12-10T10:00:00Z'), schedule: kept });
    assert.deepEqual([r.nextPeriod, iso(r.nextSendAt)], ['2026-11', '2026-12-15T13:00:00.000Z']);
    r = job.nextSendInfo({ now: at('2026-12-16T10:00:00Z'), schedule: kept, current: { period: '2026-11', status: 'sent' } });
    assert.deepEqual([r.nextPeriod, iso(r.nextSendAt)], ['2026-12', '2027-01-05T13:00:00.000Z']);
    const late = sched({ enabledFromPeriod: '2026-12' });
    r = job.nextSendInfo({ now: at('2026-12-10T10:00:00Z'), schedule: late });
    assert.deepEqual([r.nextPeriod, iso(r.nextSendAt)], ['2026-12', '2027-01-04T13:00:00.000Z']);
  });

  it('a paused partial send is not the next email: the panel moves on to next month', () => {
    const r = job.nextSendInfo({
      now: at('2026-12-05T10:00:00Z'),
      schedule: sched(null),
      current: { period: '2026-11', status: 'paused', pausedFrom: 'partially_sent', sendAt: at('2026-12-04T13:00:00Z') },
    });
    assert.deepEqual([r.nextPeriod, iso(r.nextSendAt)], ['2026-12', '2027-01-04T13:00:00.000Z']);
    assert.deepEqual(job.PAUSABLE_STATUSES, ['scheduled', 'ready_for_review', 'approved', 'partially_sent', 'failed']);
  });
});

describe('tick orchestration (stubbed phases)', () => {
  const PHASES = ['sweepPhase', 'ensurePhase', 'preparePhase', 'sendPhase', 'notifyPhase'];
  const saved = {};
  let calls;
  beforeEach(() => {
    calls = [];
    for (const name of PHASES) {
      saved[name] = job[name];
      job[name] = async ({ now, result }) => {
        calls.push({ name, now, result });
      };
    }
  });
  afterEach(() => {
    for (const name of PHASES) job[name] = saved[name];
  });

  it('runs every phase once, in order, with the same now and result bag', async () => {
    const now = new Date('2026-12-04T13:20:00Z');
    const r = await job.tick({ now });
    assert.deepEqual(calls.map((c) => c.name), PHASES);
    for (const c of calls) {
      assert.equal(c.now, now);
      assert.equal(c.result, r);
    }
    assert.equal(r.period, '2026-11');
    assert.equal(r.failures, 0);
  });

  it('a phase that throws is counted and logged; the later phases still run; tick never throws', async () => {
    job.preparePhase = async () => {
      throw new Error('boom');
    };
    const realError = console.error;
    const logged = [];
    console.error = (...a) => logged.push(a.join(' '));
    let r;
    try {
      r = await job.tick({ now: new Date('2026-12-04T13:20:00Z') });
    } finally {
      console.error = realError;
    }
    assert.deepEqual(calls.map((c) => c.name), ['sweepPhase', 'ensurePhase', 'sendPhase', 'notifyPhase']);
    assert.equal(r.failures, 1);
    assert.ok(logged.some((l) => l.includes('preparePhase') && l.includes('boom')));
  });
});

describe('ensurePhase scope (stubbed query)', () => {
  let realFind;
  let query;
  beforeEach(() => {
    realFind = Subscription.find;
    query = null;
    Subscription.find = (q) => {
      query = q;
      return { select() { return this; }, lean: async () => [] };
    };
  });
  afterEach(() => {
    Subscription.find = realFind;
  });

  it('paid orgs only: active or trialing, not free, with an org (query shape pinned)', async () => {
    const result = {};
    await job.ensurePhase({ now: new Date('2026-12-03T13:20:00Z'), result });
    assert.deepEqual(query, {
      status: { $in: ['active', 'trialing'] },
      planId: { $ne: 'free' },
      organizationId: { $ne: null },
    });
    assert.equal(result.orgs, 0);
  });

  it('nothing can be due on the 1st or 2nd: no org is even loaded', async () => {
    const Organization = require('../src/models/Organization');
    const realById = Organization.findById;
    let loaded = 0;
    Organization.findById = () => {
      loaded += 1;
      return { select() { return this; }, lean: async () => null };
    };
    Subscription.find = () => ({ select() { return this; }, lean: async () => [{ organizationId: 'org1' }] });
    try {
      const result = {};
      await job.ensurePhase({ now: new Date('2026-12-02T23:20:00Z'), result });
      assert.equal(result.orgs, 1);
      assert.equal(loaded, 0);
      await job.ensurePhase({ now: new Date('2026-12-03T00:20:00Z'), result: {} });
      assert.equal(loaded, 1, 'from the 3rd on, orgs are checked');
    } finally {
      Organization.findById = realById;
    }
  });
});

describe('module surface', () => {
  it('the 1st-of-month job is gone; tick and the phases are exported for the cron and tests', () => {
    assert.equal(job.runMonthlyReports, undefined);
    for (const name of ['tick', 'sweepPhase', 'ensurePhase', 'preparePhase', 'sendPhase', 'notifyPhase']) {
      assert.equal(typeof job[name], 'function', name);
    }
    assert.equal(job.MAX_ATTEMPTS, 3);
    assert.equal(job.SHARE_TTL_DAYS, 90);
    assert.equal(job.EXPIRE_DAYS, 14);
    assert.equal(job.STUCK_MS, 15 * 60 * 1000);
  });
});
