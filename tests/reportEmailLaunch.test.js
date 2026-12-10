/**
 * Launch cutoff for the monthly email (Report Builder v2).
 *
 * Months before the first v2 month belonged to the old 1st-of-month job,
 * which never retried a month it missed. The first hourly tick after deploy
 * must not "catch up" those months: a November report that was never emailed
 * stays unsent, exactly as under the old job.
 */
const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');

const Subscription = require('../src/models/Subscription');
const ReportDelivery = require('../src/models/ReportDelivery');
const reportEmailService = require('../src/services/reportEmailService');
const monthlyReportService = require('../src/services/monthlyReportService');

describe('report email launch cutoff', () => {
  let savedEnv;
  let savedFind;

  beforeEach(() => {
    savedEnv = process.env.REPORT_EMAIL_FIRST_PERIOD;
    delete process.env.REPORT_EMAIL_FIRST_PERIOD;
    savedFind = Subscription.find;
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.REPORT_EMAIL_FIRST_PERIOD;
    else process.env.REPORT_EMAIL_FIRST_PERIOD = savedEnv;
    Subscription.find = savedFind;
  });

  it('defaults to December 2026, and an env override must be a real month', () => {
    assert.equal(reportEmailService.firstEmailPeriod(), '2026-12');
    process.env.REPORT_EMAIL_FIRST_PERIOD = '2027-02';
    assert.equal(reportEmailService.firstEmailPeriod(), '2027-02');
    process.env.REPORT_EMAIL_FIRST_PERIOD = '2027-13';
    assert.equal(reportEmailService.firstEmailPeriod(), '2026-12');
    process.env.REPORT_EMAIL_FIRST_PERIOD = 'soon';
    assert.equal(reportEmailService.firstEmailPeriod(), '2026-12');
  });

  it('isBeforeLaunch compares months', () => {
    assert.equal(reportEmailService.isBeforeLaunch('2026-11'), true);
    assert.equal(reportEmailService.isBeforeLaunch('2025-12'), true);
    assert.equal(reportEmailService.isBeforeLaunch('2026-12'), false);
    assert.equal(reportEmailService.isBeforeLaunch('2027-01'), false);
  });

  it('the first tick after a mid-December deploy creates nothing for November', async () => {
    let queried = false;
    Subscription.find = () => {
      queried = true;
      throw new Error('ensure must not look for November deliveries');
    };
    const result = {};
    await monthlyReportService.ensurePhase({ now: new Date('2026-12-10T10:20:00Z'), result });
    assert.equal(queried, false);
    assert.equal(result.created, undefined);
  });

  it('the panel announces December, not a November catch-up', () => {
    const schedule = reportEmailService.effectiveSchedule(null);
    const next = monthlyReportService.nextSendInfo({ now: new Date('2026-12-10T10:00:00Z'), schedule, current: null, legacySent: false });
    assert.equal(next.nextPeriod, '2026-12');
    assert.equal(new Date(next.nextSendAt).toISOString(), '2027-01-04T13:00:00.000Z');
  });

  it('November cannot be paused into existence either', async () => {
    const savedFindOne = ReportDelivery.findOne;
    ReportDelivery.findOne = () => ({ lean: async () => null });
    after(() => {
      ReportDelivery.findOne = savedFindOne;
    });
    await assert.rejects(
      monthlyReportService.pauseDelivery({ workspaceId: '0123456789abcdef01234567', period: '2026-11', userId: null, now: new Date('2026-12-10T10:00:00Z') }),
      (err) => err.status === 404
    );
  });

  it('December onward is unaffected', async () => {
    let queried = false;
    Subscription.find = () => {
      queried = true;
      return { select: () => ({ lean: async () => [] }) };
    };
    await monthlyReportService.ensurePhase({ now: new Date('2027-01-03T13:20:00Z'), result: {} });
    assert.equal(queried, true);
  });
});
