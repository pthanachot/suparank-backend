/**
 * Welcome series (services/newsletter/automationService.js, the BLOCK D admin
 * routes, and the enroll hooks in subscriberService) against a real in-memory
 * MongoDB. Only the mailer and the system-settings cache are faked
 * (require.cache, before anything is required); render.js, campaignService,
 * subscriberService and the real send worker run for real, so a welcome email
 * is followed from "confirm" to an email in the outbox.
 *
 * Invariants that matter for real inboxes:
 *   - a step campaign is never materialized from the audience (that would
 *     email the whole list) and never finishes on its own,
 *   - one email per (step, person), even with ticks racing,
 *   - the series replaces the single welcome email while it is on,
 *   - people who left the list exit the series,
 *   - turning the series off holds everyone; turning it on resumes them,
 *     without a burst of every missed email at once.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';
process.env.APP_URL = 'https://app.test';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');

const SRC = path.join(__dirname, '..', '..', 'src');

// ── fakes ──
const outbox = [];
let sendImpl = async (opts) => {
  outbox.push(opts);
  return { messageId: opts.messageId };
};
const mailPath = require.resolve(path.join(SRC, 'utils/emailService.js'));
require.cache[mailPath] = {
  id: mailPath,
  filename: mailPath,
  loaded: true,
  exports: {
    sendEmail: (opts) => sendImpl(opts),
    sendVerificationCodeEmail: async () => {},
    sendPasswordResetCodeEmail: async () => {},
  },
};
const systemState = { emailNotificationsEnabled: true, maintenanceMode: false };
const sysPath = require.resolve(path.join(SRC, 'services/systemSettingsService.js'));
require.cache[sysPath] = {
  id: sysPath,
  filename: sysPath,
  loaded: true,
  exports: {
    getSettings: () => systemState,
    loadSettings: async () => systemState,
    updateSettings: async () => systemState,
    onSettingsChange: () => {},
    DEFAULTS: {},
  },
};

const { connect, clear, disconnect } = require('../helpers/memoryMongo');
const NewsletterCampaign = require(path.join(SRC, 'models/NewsletterCampaign'));
const NewsletterSend = require(path.join(SRC, 'models/NewsletterSend'));
const NewsletterSubscriber = require(path.join(SRC, 'models/NewsletterSubscriber'));
const NewsletterAutomation = require(path.join(SRC, 'models/NewsletterAutomation'));
const Enrollment = require(path.join(SRC, 'models/NewsletterAutomationEnrollment'));
const AdminAuditLog = require(path.join(SRC, 'models/AdminAuditLog'));
const settingsService = require(path.join(SRC, 'services/newsletter/settingsService'));
const campaignService = require(path.join(SRC, 'services/newsletter/campaignService'));
const subscriberService = require(path.join(SRC, 'services/newsletter/subscriberService'));
const automationService = require(path.join(SRC, 'services/newsletter/automationService'));
const sender = require(path.join(SRC, 'services/newsletter/sender'));
const tokens = require(path.join(SRC, 'services/newsletter/tokens'));
const AUDIT = require(path.join(SRC, 'services/adminAuditActions'));

automationService._setAutoKick(false);

const DAY = automationService.DAY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;

async function addSubscriber(over = {}) {
  seq += 1;
  return NewsletterSubscriber.create({
    email: `reader${seq}@example.com`,
    name: `Reader${seq} Example`,
    status: 'subscribed',
    subscribedAt: new Date(),
    unsubToken: tokens.randomToken(),
    ...over,
  });
}

async function settings(patch = {}) {
  await settingsService.updateSettings({
    postalAddress: '1 Main St, Springfield',
    fromName: 'SupaRank News',
    fromEmail: 'news@suparank.ai',
    sendRatePerMinute: 1000,
    ...patch,
  });
}

const STEP = (over = {}) => ({
  delayDays: 0,
  subject: 'Welcome {{first_name|there}}',
  preheader: 'Glad you are here',
  content: 'Hi {{first_name|there}}.\n\nRead [the guide](https://suparank.ai/guide).',
  ...over,
});

async function save(body, opts) {
  const { result } = await automationService.saveWelcome(body, { by: 'admin@x.co', ...opts });
  return result;
}

async function threeSteps({ enabled = true } = {}) {
  return save({
    enabled,
    steps: [
      STEP({ subject: 'Welcome' }),
      STEP({ delayDays: 3, subject: 'Our best posts' }),
      STEP({ delayDays: 7, subject: 'Meet SupaRank' }),
    ],
  });
}

/** One cron minute at `at`: the welcome tick, then the send worker (as index.js runs them). */
async function minute(at) {
  const a = await automationService.tick({ now: at });
  await sender.tick({ now: at });
  return a;
}

async function rejects(promise, { status, code }) {
  await assert.rejects(promise, (err) => {
    if (status) assert.equal(err.status, status);
    if (code) assert.equal(err.code, code);
    assert.ok(!String(err.message).includes('—'), 'no em dash in messages');
    return true;
  });
}

before(async () => {
  await connect();
  await Promise.all([
    NewsletterSend.init(),
    NewsletterSubscriber.init(),
    NewsletterCampaign.init(),
    NewsletterAutomation.init(),
    Enrollment.init(),
  ]);
});
after(async () => {
  await disconnect();
});
beforeEach(async () => {
  await clear();
  settingsService._resetCache();
  outbox.length = 0;
  sendImpl = async (opts) => {
    outbox.push(opts);
    return { messageId: opts.messageId };
  };
  systemState.emailNotificationsEnabled = true;
  await settings();
});

// ─── pure helpers ───────────────────────────────────────────────────────────

describe('pure helpers', () => {
  it('remapCursor continues after the last received step that is still in the series', () => {
    const { remapCursor } = automationService;
    // waiting for old step 1 (received a), b removed, c kept
    assert.equal(remapCursor(['a', 'b', 'c'], ['a', 'c'], 1), 1);
    // received a and b; b removed: continue after a -> c next
    assert.equal(remapCursor(['a', 'b', 'c'], ['a', 'c'], 2), 1);
    // received a; a removed: start at the beginning of what is left
    assert.equal(remapCursor(['a', 'b'], ['b'], 1), 0);
    // a new step inserted before the received ones is skipped
    assert.equal(remapCursor(['a', 'b'], ['x', 'a', 'b'], 2), 3);
    // a new step after the cursor is next
    assert.equal(remapCursor(['a', 'b'], ['a', 'x', 'b'], 1), 1);
    // nothing received yet
    assert.equal(remapCursor(['a'], ['x', 'a'], 0), 0);
  });

  it('nextDueAt keeps the planned day and never less than the planned gap', () => {
    const steps = [{ delayDays: 0 }, { delayDays: 3 }, { delayDays: 3 }];
    const enrolled = new Date('2026-01-01T00:00:00Z');
    // on time: day 3 after signup
    assert.equal(automationService.nextDueAt(enrolled, steps, 0, enrolled).toISOString(), '2026-01-04T00:00:00.000Z');
    // 10 days late: 3 days after this email, not right away
    const late = new Date('2026-01-11T00:00:00Z');
    assert.equal(automationService.nextDueAt(enrolled, steps, 0, late).toISOString(), '2026-01-14T00:00:00.000Z');
    // same day steps: due now
    assert.equal(automationService.nextDueAt(enrolled, steps, 1, late).toISOString(), late.toISOString());
  });

  it('cleanSteps validates delays, order, count, ids and text', () => {
    const { cleanSteps } = automationService;
    assert.deepEqual(cleanSteps(undefined), []);
    assert.throws(() => cleanSteps('x'), /list/);
    assert.throws(() => cleanSteps([STEP({ delayDays: 61 })]), (e) => e.status === 400);
    assert.throws(() => cleanSteps([STEP({ delayDays: 1.5 })]), (e) => e.status === 400);
    assert.throws(() => cleanSteps([STEP({ delayDays: '2' })]), (e) => e.status === 400);
    assert.throws(() => cleanSteps([STEP({ delayDays: 5 }), STEP({ delayDays: 2 })]), (e) => e.code === 'invalid_order' && e.extra.step === 1);
    assert.throws(() => cleanSteps(Array.from({ length: 7 }, () => STEP())), /6 emails at most/);
    const id = '507f191e810c19729de860ea';
    assert.throws(() => cleanSteps([STEP({ id }), STEP({ id })]), /twice/);
    assert.throws(() => cleanSteps([STEP({ id: 'nope' })]), /invalid id/);
    assert.throws(() => cleanSteps([STEP({ subject: 'a\nb' })]), /one line/);
    assert.throws(() => cleanSteps([STEP({ trackOpens: 'yes' })]), /true or false/);
    const ok = cleanSteps([STEP({ id: id.toUpperCase(), trackClicks: false })]);
    assert.equal(ok[0].id, id);
    assert.equal(ok[0].trackClicks, false);
  });
});

// ─── save ───────────────────────────────────────────────────────────────────

describe('saveWelcome', () => {
  it('starts empty, saves draft steps that stay out of the campaign list', async () => {
    const empty = await automationService.getWelcome();
    assert.equal(empty.automation.enabled, false);
    assert.deepEqual(empty.automation.steps, []);
    assert.deepEqual(empty.enrollments, { active: 0, completed: 0, exited: 0 });
    assert.equal(empty.setup.postalAddress, true);

    const r = await threeSteps({ enabled: false });
    assert.equal(r.automation.steps.length, 3);
    assert.deepEqual(r.automation.steps.map((s) => s.delayDays), [0, 3, 7]);
    assert.ok(r.automation.steps.every((s) => s.status === 'draft'));
    assert.equal(r.automation.steps[1].subject, 'Our best posts');
    assert.equal(r.automation.steps[0].stats.sent, 0);
    const docs = await NewsletterCampaign.find({}).lean();
    assert.ok(docs.every((c) => c.kind === 'automation'));
    const list = await campaignService.list({});
    assert.equal(list.campaigns.length, 0, 'steps never show in the campaign list');
  });

  it('turning on needs steps, the postal address and a subject + content on each step', async () => {
    await rejects(save({ enabled: true, steps: [] }), { status: 400, code: 'no_steps' });
    await rejects(save({ enabled: true, steps: [STEP(), STEP({ subject: '  ' })] }), { status: 400, code: 'missing_subject' });
    await rejects(save({ enabled: true, steps: [STEP({ content: '' })] }), { status: 400, code: 'empty_content' });
    await settings({ postalAddress: '' });
    await rejects(save({ enabled: true, steps: [STEP()] }), { status: 400, code: 'missing_postal_address' });
    await rejects(save({ steps: [STEP()] }), { status: 400, code: 'invalid_input' });
    // nothing was created by the failed saves
    assert.equal(await NewsletterCampaign.countDocuments({}), 0);
  });

  it('on: step campaigns are sending + materialized; the worker never builds an audience or finishes them', async () => {
    await addSubscriber();
    await addSubscriber();
    const r = await threeSteps();
    assert.equal(r.automation.enabled, true);
    assert.ok(r.automation.enabledAt);
    const docs = await NewsletterCampaign.find({ kind: 'automation' }).lean();
    for (const c of docs) {
      assert.equal(c.status, 'sending');
      assert.ok(c.materializedAt, 'materializedAt set with the status');
      assert.ok(c.startedAt);
      assert.equal(c.sentFromEmail, 'news@suparank.ai');
    }
    const t = await sender.tick();
    assert.equal(t.sent, 0);
    assert.equal(t.finished, 0);
    assert.equal(await NewsletterSend.countDocuments({}), 0, 'no rows from the audience');
    assert.ok((await NewsletterCampaign.find({ kind: 'automation' }).lean()).every((c) => c.status === 'sending'));
  });

  it('rejects a stale version and an id that is not a step', async () => {
    const r = await threeSteps({ enabled: false });
    const v = r.automation.version;
    await save({ enabled: false, steps: r.automation.steps, version: v });
    await rejects(save({ enabled: false, steps: r.automation.steps, version: v }), { status: 409, code: 'version_conflict' });
    const other = await NewsletterCampaign.create({ subject: 'Issue', content: 'x' });
    await rejects(save({ enabled: false, steps: [STEP({ id: String(other._id) })] }), { status: 400, code: 'unknown_step' });
  });

  it('edits keep ids; removing a step cancels it and its queued rows', async () => {
    const r = await threeSteps();
    const [a, b, c] = r.automation.steps;
    const sub = await addSubscriber();
    await NewsletterSend.create({ campaignId: b.id, subscriberId: sub._id, email: sub.email, status: 'queued' });
    const r2 = await save({
      enabled: true,
      version: r.automation.version,
      steps: [{ ...a, subject: 'Welcome aboard' }, c],
    });
    assert.deepEqual(r2.automation.steps.map((s) => s.id), [a.id, c.id]);
    assert.equal(r2.automation.steps[0].subject, 'Welcome aboard');
    const bDoc = await NewsletterCampaign.findById(b.id).lean();
    assert.equal(bDoc.status, 'canceled');
    assert.equal((await NewsletterSend.findOne({ campaignId: b.id }).lean()).status, 'canceled');
    // a step that was removed cannot come back by id
    await rejects(save({ enabled: true, steps: [a, b] }), { status: 400, code: 'unknown_step' });
  });

  it('off pauses the steps (reason empty); on resumes them; breaker pauses stay', async () => {
    const r = await threeSteps();
    const [a, b] = r.automation.steps;
    await NewsletterCampaign.updateOne({ _id: b.id }, { $set: { status: 'paused', pauseReason: 'smtp_errors' } });
    const off = await save({ enabled: false, steps: r.automation.steps });
    assert.equal(off.automation.steps[0].status, 'paused');
    assert.equal(off.automation.steps[0].pauseReason, '');
    assert.equal(off.automation.steps[1].pauseReason, 'smtp_errors');
    const on = await save({ enabled: true, steps: off.automation.steps });
    assert.equal(on.automation.steps[0].status, 'sending');
    assert.equal(on.automation.steps[1].status, 'paused', 'the admin resumes a breaker pause');
    assert.equal(on.automation.steps[1].pauseReason, 'smtp_errors');
    assert.equal(String(a.id), on.automation.steps[0].id);
  });
});

// ─── enroll + tick + send ───────────────────────────────────────────────────

describe('enroll and tick', () => {
  it('confirm enrolls instead of sending the single welcome email; the worker delivers step 1', async () => {
    await settings({ welcome: { enabled: true, subject: 'Legacy welcome', content: 'Hi' } });
    await threeSteps();
    const token = tokens.randomToken();
    await addSubscriber({ status: 'pending', subscribedAt: null, confirmToken: token, confirmSentAt: new Date() });
    const res = await subscriberService.confirm(token);
    assert.equal(res.status, 'confirmed');
    await subscriberService._flushBackground();
    assert.equal(outbox.length, 0, 'no legacy welcome while the series is on');
    const e = await Enrollment.findOne({}).lean();
    assert.ok(e);
    assert.equal(e.status, 'active');
    assert.equal(e.step, 0);

    const t = await automationService.tick();
    assert.equal(t.queued, 1);
    const s = await sender.tick();
    assert.equal(s.sent, 1);
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].subject, 'Welcome');
    assert.ok(outbox[0].headers['List-Unsubscribe'], 'a normal newsletter email, with one-click unsubscribe');
    const step0 = await NewsletterCampaign.findOne({ subject: 'Welcome' }).lean();
    assert.equal(step0.status, 'sending', 'never finished');
    assert.equal(step0.recipientCount, 1);
    const after1 = await Enrollment.findById(e._id).lean();
    assert.equal(after1.step, 1);
    // Day 3 after signup (plus the few ms between signup and this tick: the
    // planned gap between two emails is kept).
    const drift = after1.nextAt.getTime() - (new Date(e.enrolledAt).getTime() + 3 * DAY);
    assert.ok(drift >= 0 && drift < 5000, `nextAt is day 3 after signup (drift ${drift} ms)`);
  });

  it('series off: the single welcome email goes out as before and nobody is enrolled', async () => {
    await settings({ welcome: { enabled: true, subject: 'Legacy welcome', content: 'Hi' } });
    await threeSteps({ enabled: false });
    const token = tokens.randomToken();
    await addSubscriber({ status: 'pending', subscribedAt: null, confirmToken: token, confirmSentAt: new Date() });
    await subscriberService.confirm(token);
    await subscriberService._flushBackground();
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].subject, 'Legacy welcome');
    assert.equal(await Enrollment.countDocuments({}), 0);
  });

  it('signup with double opt-in off enrolls right away', async () => {
    await settings({ doubleOptIn: false });
    await threeSteps();
    await subscriberService.subscribe({ email: 'fresh@example.com', source: 'site' });
    await subscriberService._flushBackground();
    const sub = await NewsletterSubscriber.findOne({ email: 'fresh@example.com' }).lean();
    assert.equal(sub.status, 'subscribed');
    assert.equal(await Enrollment.countDocuments({ subscriberId: sub._id }), 1);
  });

  it('enroll is idempotent and skips people who are not subscribed', async () => {
    await threeSteps();
    const sub = await addSubscriber();
    const [x, y] = await Promise.all([automationService.enroll(sub), automationService.enroll(sub)]);
    assert.equal([x.enrolled, y.enrolled].filter(Boolean).length, 1);
    assert.equal(await Enrollment.countDocuments({}), 1);
    const pending = await addSubscriber({ status: 'pending' });
    const r = await automationService.enroll(pending);
    assert.equal(r.enrolled, false);
    assert.equal(r.seriesOn, true);
  });

  it('walks the whole series on schedule, then completes', async () => {
    await threeSteps();
    const sub = await addSubscriber();
    const t0 = new Date();
    await automationService.enroll(sub, { now: t0 });
    assert.equal((await minute(t0)).queued, 1);
    assert.equal((await minute(new Date(t0.getTime() + 2 * DAY))).queued, 0, 'not due yet');
    assert.equal((await minute(new Date(t0.getTime() + 3 * DAY))).queued, 1);
    const last = await minute(new Date(t0.getTime() + 7 * DAY));
    assert.equal(last.queued, 1);
    assert.equal(last.completed, 1);
    const e = await Enrollment.findOne({}).lean();
    assert.equal(e.status, 'completed');
    assert.equal(await NewsletterSend.countDocuments({ subscriberId: sub._id, status: 'sent' }), 3);
    assert.deepEqual(
      outbox.map((m) => m.subject),
      ['Welcome', 'Our best posts', 'Meet SupaRank']
    );
    const view = await automationService.getWelcome();
    assert.deepEqual(view.enrollments, { active: 0, completed: 1, exited: 0 });
  });

  it('racing ticks queue each step once', async () => {
    await threeSteps();
    const subs = await Promise.all([addSubscriber(), addSubscriber(), addSubscriber()]);
    for (const s of subs) await automationService.enroll(s);
    const results = await Promise.all([automationService.tick(), automationService.tick(), automationService.tick()]);
    assert.equal(results.reduce((n, r) => n + r.queued, 0), 3);
    assert.equal(await NewsletterSend.countDocuments({}), 3);
    assert.ok((await Enrollment.find({}).lean()).every((e) => e.step === 1));
  });

  it('people who left the list exit; the worker skips a row queued before they left', async () => {
    await threeSteps();
    const stay = await addSubscriber();
    const leave = await addSubscriber();
    await automationService.enroll(stay);
    await automationService.enroll(leave);
    await NewsletterSubscriber.updateOne({ _id: leave._id }, { $set: { status: 'unsubscribed' } });
    const t = await automationService.tick();
    assert.equal(t.queued, 1);
    assert.equal(t.exited, 1);
    const e = await Enrollment.findOne({ subscriberId: leave._id }).lean();
    assert.equal(e.status, 'exited');
    assert.equal(e.exitReason, 'unsubscribed');
    assert.equal((await automationService.getWelcome()).enrollments.exited, 1);
  });

  it('off holds everyone; on resumes without a burst of missed emails', async () => {
    const r = await threeSteps();
    const sub = await addSubscriber();
    const t0 = new Date(Date.now() - 20 * DAY);
    await automationService.enroll(sub, { now: t0 });
    await minute(t0);
    const off = await save({ enabled: false, steps: r.automation.steps });
    assert.equal((await automationService.tick()).queued, 0, 'nothing while off');
    await save({ enabled: true, steps: off.automation.steps });
    // 20 days late: step 2 goes now, step 3 four days later (7 - 3), not now.
    const now = new Date();
    assert.equal((await automationService.tick({ now })).queued, 1);
    assert.equal((await automationService.tick({ now: new Date(now.getTime() + 60 * 1000) })).queued, 0);
    const e = await Enrollment.findOne({}).lean();
    assert.equal(e.step, 2);
    assert.ok(Math.abs(e.nextAt.getTime() - (now.getTime() + 4 * DAY)) < 1000);
  });

  it('removing a step re-points people waiting for it', async () => {
    const r = await threeSteps();
    const [a, b, c] = r.automation.steps;
    const sub = await addSubscriber();
    const t0 = new Date(Date.now() - DAY);
    await automationService.enroll(sub, { now: t0 });
    await automationService.tick({ now: t0 }); // a queued, waiting for b (day 3)
    await save({ enabled: true, steps: [a, c] });
    const e = await Enrollment.findOne({}).lean();
    assert.equal(e.step, 1, 'now waiting for c');
    assert.equal(e.nextAt.getTime(), t0.getTime() + 7 * DAY);
    // removing every step completes the people still in it
    await save({ enabled: false, steps: [] });
    assert.equal((await Enrollment.findOne({}).lean()).status, 'completed');
    assert.ok(b);
  });

  it('a step paused by the kill switch resumes on its own; a breaker pause needs resumeStep', async () => {
    const r = await threeSteps();
    const [a, b] = r.automation.steps;
    systemState.emailNotificationsEnabled = false;
    await sender.tick();
    assert.equal((await NewsletterCampaign.findById(a.id).lean()).pauseReason, 'email_disabled');
    assert.equal((await automationService.tick()).resumed, 0, 'still off');
    systemState.emailNotificationsEnabled = true;
    await NewsletterCampaign.updateOne({ _id: b.id }, { $set: { pauseReason: 'smtp_errors' } });
    const t = await automationService.tick();
    assert.equal(t.resumed, 2);
    assert.equal((await NewsletterCampaign.findById(a.id).lean()).status, 'sending');
    assert.equal((await NewsletterCampaign.findById(b.id).lean()).status, 'paused');
    await automationService.resumeStep(b.id, { by: 'admin@x.co', kick: false });
    assert.equal((await NewsletterCampaign.findById(b.id).lean()).status, 'sending');
    const other = await NewsletterCampaign.create({ subject: 'x', content: 'y', status: 'paused' });
    await rejects(automationService.resumeStep(String(other._id), { kick: false }), { status: 404, code: 'not_found' });
  });

  it('resumeStep refuses while the series is off', async () => {
    const r = await threeSteps({ enabled: false });
    await rejects(automationService.resumeStep(r.automation.steps[0].id, { kick: false }), { status: 409, code: 'series_off' });
  });

  it('erasing a subscriber deletes their enrollment', async () => {
    await threeSteps();
    const sub = await addSubscriber();
    await automationService.enroll(sub);
    await subscriberService.remove(String(sub._id));
    assert.equal(await Enrollment.countDocuments({}), 0);
  });
});

// ─── order, races and steps touched outside the series ──────────────────────

/** Run `fn` once, right before the next query from `Model.find(filter)` with `key` in the filter executes. */
function beforeNextFind(Model, key, fn) {
  const orig = Model.find;
  Model.find = function patched(...args) {
    const q = orig.apply(this, args);
    if (args[0] && key in args[0]) {
      Model.find = orig;
      const exec = q.exec.bind(q);
      q.exec = async (...a) => {
        await fn();
        return exec(...a);
      };
    }
    return q;
  };
  return () => {
    Model.find = orig;
  };
}

/** Run `fn` once, right before the next `Model[method](...)` call. */
function beforeNext(Model, method, fn) {
  const orig = Model[method];
  Model[method] = async function patched(...args) {
    Model[method] = orig;
    await fn();
    return orig.apply(this, args);
  };
  return () => {
    Model[method] = orig;
  };
}

const subjects = () => outbox.map((m) => m.subject);

describe('order, races and steps touched outside the series', () => {
  it('a step moved to sending outside the series never emails the list, and is paused again while off', async () => {
    for (let i = 0; i < 3; i += 1) await addSubscriber();
    const r = await save({ enabled: false, steps: [STEP()] });
    const id = r.automation.steps[0].id;
    assert.ok((await NewsletterCampaign.findById(id).lean()).materializedAt, 'materializedAt is set on a draft step');
    // e.g. the regular "send now" route on the draft step
    await NewsletterCampaign.updateOne({ _id: id }, { $set: { status: 'sending', startedAt: new Date() } });
    await sender.tick();
    assert.equal(outbox.length, 0, 'no audience was built');
    assert.equal(await NewsletterSend.countDocuments({}), 0);
    const t = await automationService.tick();
    assert.equal(t.paused, 1);
    assert.equal((await NewsletterCampaign.findById(id).lean()).status, 'paused');
  });

  it('series off: a step resumed outside the series is paused again before its queued rows go out', async () => {
    const r = await threeSteps();
    const sub = await addSubscriber();
    await automationService.enroll(sub);
    await automationService.tick(); // email 1 queued
    await save({ enabled: false, steps: r.automation.steps });
    // e.g. the regular "resume" route on the paused step
    await NewsletterCampaign.updateOne({ _id: r.automation.steps[0].id }, { $set: { status: 'sending' } });
    const t = await minute(new Date());
    assert.equal(t.paused, 1);
    assert.equal(outbox.length, 0, 'nothing goes out while the series is off');
    assert.equal(await NewsletterSend.countDocuments({ status: 'queued' }), 1, 'the row waits for the series');
  });

  it('series on: a step left paused by "off" (a save racing a tick) is resumed by the tick', async () => {
    const r = await threeSteps();
    await NewsletterCampaign.updateOne({ _id: r.automation.steps[1].id }, { $set: { status: 'paused', pauseReason: '' } });
    const t = await automationService.tick();
    assert.equal(t.resumed, 1);
    assert.equal((await NewsletterCampaign.findById(r.automation.steps[1].id).lean()).status, 'sending');
  });

  it('a step canceled outside the series drops out of it; saving what the page shows works', async () => {
    const r = await save({ enabled: true, steps: [STEP(), STEP({ delayDays: 3 })] });
    // e.g. the regular "cancel" route on step 2
    await NewsletterCampaign.updateOne({ _id: r.automation.steps[1].id }, { $set: { status: 'canceled' } });
    const g = await automationService.getWelcome();
    assert.deepEqual(g.automation.steps.map((s) => s.id), [r.automation.steps[0].id]);
    const again = await save({ enabled: true, version: g.automation.version, steps: g.automation.steps });
    assert.equal(again.automation.steps.length, 1);
    assert.equal((await NewsletterAutomation.findOne({}).lean()).steps.length, 1);
  });

  it('kill switch off for days: people wait, then get one email at a time with the planned gaps', async () => {
    await threeSteps();
    const sub = await addSubscriber();
    const t0 = new Date(Date.now() - 8 * DAY);
    await automationService.enroll(sub, { now: t0 });
    systemState.emailNotificationsEnabled = false;
    for (const d of [0, 3, 7]) await minute(new Date(t0.getTime() + d * DAY));
    assert.equal(await NewsletterSend.countDocuments({}), 1, 'only email 1 (queued before the pause); nothing piles up');
    systemState.emailNotificationsEnabled = true;
    const now = new Date();
    await minute(now);
    await minute(new Date(now.getTime() + 6 * 60 * 1000));
    assert.deepEqual(subjects(), ['Welcome'], 'email 2 does not follow right behind email 1');
    const e = await Enrollment.findOne({}).lean();
    assert.equal(e.step, 1);
    const sentAt = (await NewsletterSend.findOne({}).lean()).sentAt.getTime();
    assert.ok(Math.abs(e.nextAt.getTime() - (sentAt + 3 * DAY)) < 1000, 'email 2 is due 3 days after email 1 went out');
    await minute(new Date(sentAt + 3 * DAY + 60 * 1000));
    assert.deepEqual(subjects(), ['Welcome', 'Our best posts']);
  });

  it('a breaker pause on email 1 holds email 2 until email 1 went out', async () => {
    const r = await threeSteps();
    const [a] = r.automation.steps;
    const sub = await addSubscriber();
    const t0 = new Date(Date.now() - 3 * DAY);
    await automationService.enroll(sub, { now: t0 });
    await automationService.tick({ now: t0 }); // email 1 queued
    // the breaker trips on email 1 before this row goes out
    await NewsletterCampaign.updateOne({ _id: a.id }, { $set: { status: 'paused', pauseReason: 'smtp_errors' } });
    const now = new Date();
    const t = await minute(now);
    assert.equal(t.queued, 0);
    assert.equal(t.held, 1);
    assert.deepEqual(subjects(), [], 'email 2 does not go first');
    await automationService.resumeStep(a.id, { kick: false });
    await minute(new Date(now.getTime() + 6 * 60 * 1000));
    await minute(new Date(now.getTime() + 12 * 60 * 1000));
    assert.deepEqual(subjects(), ['Welcome']);
    const e = await Enrollment.findOne({}).lean();
    assert.equal(e.step, 1);
    assert.ok(e.nextAt.getTime() > now.getTime() + 2 * DAY, 'email 2 keeps its gap after email 1');
  });

  it('people whose next email is paused wait at it; the email after it never goes first', async () => {
    const r = await threeSteps();
    const b = r.automation.steps[1];
    const sub = await addSubscriber();
    const t0 = new Date(Date.now() - 8 * DAY);
    await automationService.enroll(sub, { now: t0 });
    await minute(t0); // email 1 sent
    await NewsletterCampaign.updateOne({ _id: b.id }, { $set: { status: 'paused', pauseReason: 'smtp_errors' } });
    const now = new Date();
    assert.equal((await minute(now)).queued, 0);
    assert.equal((await Enrollment.findOne({}).lean()).step, 1);
    assert.equal((await automationService.getWelcome()).automation.steps[1].waiting, 1, 'the admin sees who waits');
    await automationService.resumeStep(b.id, { kick: false });
    await minute(new Date(now.getTime() + 60 * 1000));
    assert.deepEqual(subjects(), ['Welcome', 'Our best posts']);
    const e = await Enrollment.findOne({}).lean();
    assert.equal(e.step, 2);
    assert.ok(e.nextAt.getTime() >= now.getTime() + 4 * DAY, 'email 3 is 4 days after email 2');
    await rejects(automationService.resumeStep(b.id, { kick: false }), { status: 409, code: 'not_paused' });
  });

  it('a save that re-times the series keeps the planned gap for people who are behind', async () => {
    await threeSteps();
    const sub = await addSubscriber();
    const t0 = new Date(Date.now() - 20 * DAY);
    await automationService.enroll(sub, { now: t0 });
    await minute(t0); // email 1
    const now = new Date();
    await minute(now); // email 2, 17 days late: email 3 is 4 days after it
    const g = await automationService.getWelcome();
    const [a, b, c] = g.automation.steps;
    // email 3 moves from day 7 to day 8, and a 4th email is added
    await save({ enabled: true, steps: [a, b, { ...c, delayDays: 8 }, STEP({ delayDays: 14, subject: 'Fourth' })] });
    const e = await Enrollment.findOne({}).lean();
    assert.equal(e.step, 2);
    assert.ok(Math.abs(e.nextAt.getTime() - (now.getTime() + 5 * DAY)) < 1000, '8 - 3 = 5 days after email 2');
    assert.equal((await minute(new Date(now.getTime() + 60 * 1000))).queued, 0, 'no email 3 right after email 2');
  });

  it('a save that lands while a tick reads the due list never makes it skip an email', async () => {
    const r = await save({
      enabled: true,
      steps: [STEP({ subject: 'A' }), STEP({ delayDays: 3, subject: 'B' }), STEP({ delayDays: 7, subject: 'C' })],
    });
    const sub = await addSubscriber();
    const t0 = new Date(Date.now() - 3 * DAY);
    await automationService.enroll(sub, { now: t0 });
    await minute(t0); // A, now waiting for B
    // The admin removes A after the tick read the series, before its due query runs.
    const restore = beforeNextFind(Enrollment, 'nextAt', () => save({ enabled: true, steps: r.automation.steps.slice(1) }));
    const now = new Date();
    let raced;
    try {
      raced = await minute(now);
    } finally {
      restore();
    }
    assert.equal((await NewsletterAutomation.findOne({}).lean()).steps.length, 2, 'the save landed inside the tick');
    assert.equal(raced.queued, 0, 'the tick saw the series change and stopped');
    await minute(new Date(now.getTime() + 60 * 1000));
    await minute(new Date(now.getTime() + 5 * DAY));
    assert.deepEqual(subjects(), ['A', 'B', 'C']);
    assert.equal((await Enrollment.findOne({}).lean()).status, 'completed');
  });

  it('a save that lands while a tick queues an email takes the row back and never skips the next one', async () => {
    const r = await save({
      enabled: true,
      steps: [STEP({ subject: 'A' }), STEP({ delayDays: 3, subject: 'B' }), STEP({ delayDays: 7, subject: 'C' })],
    });
    const [a, b, c] = r.automation.steps;
    const sub = await addSubscriber();
    const t0 = new Date(Date.now() - 3 * DAY);
    await automationService.enroll(sub, { now: t0 });
    await minute(t0); // A, now waiting for B
    // The admin removes B while the tick is queuing B for this person.
    const restore = beforeNext(NewsletterSend, 'create', () => save({ enabled: true, steps: [a, c] }));
    try {
      await minute(new Date());
    } finally {
      restore();
    }
    assert.equal(await NewsletterSend.countDocuments({ campaignId: b.id }), 0, 'the B row was taken back');
    const e = await Enrollment.findOne({}).lean();
    assert.equal(e.step, 1, 'waiting for C');
    await minute(new Date(t0.getTime() + 7 * DAY + 60 * 1000));
    assert.deepEqual(subjects(), ['A', 'C']);
  });

  it('an erase that lands while the tick queues an email leaves no row with the address', async () => {
    await save({ enabled: true, steps: [STEP(), STEP({ delayDays: 3 })] });
    const sub = await addSubscriber();
    await automationService.enroll(sub);
    const restore = beforeNext(NewsletterSend, 'create', () => subscriberService.remove(String(sub._id)));
    try {
      await automationService.tick();
    } finally {
      restore();
    }
    assert.equal(await NewsletterSubscriber.countDocuments({ _id: sub._id }), 0);
    assert.equal(await NewsletterSend.countDocuments({ email: sub.email }), 0);
    assert.equal(await Enrollment.countDocuments({}), 0);
  });

  it('an erase that a tick insert lands in the middle of still removes every row', async () => {
    await threeSteps();
    const sub = await addSubscriber();
    let inserted = false;
    const restore = beforeNext(NewsletterSubscriber, 'deleteOne', async () => {
      // a welcome tick that loaded this person before the erase inserts now
      await NewsletterSend.create({ campaignId: (await NewsletterCampaign.findOne({}).lean())._id, subscriberId: sub._id, email: sub.email });
      inserted = true;
    });
    try {
      await subscriberService.remove(String(sub._id));
    } finally {
      restore();
    }
    assert.ok(inserted, 'the row landed in the middle of the erase');
    assert.equal(await NewsletterSend.countDocuments({ email: sub.email }), 0);
  });
});

// ─── the regular campaign actions refuse steps ──────────────────────────────

describe('regular campaign actions refuse welcome series steps', () => {
  const refused = (promise) => rejects(promise, { status: 409, code: 'automation_step' });

  it('send now, schedule, pause, resume, cancel, delete and duplicate answer 409 automation_step', async () => {
    for (let i = 0; i < 2; i += 1) await addSubscriber();
    // A draft step (series off): send now / schedule / delete / duplicate.
    const off = await save({ enabled: false, steps: [STEP(), STEP({ delayDays: 3, subject: 'Two' })] });
    const [draftId] = off.automation.steps.map((s) => s.id);
    assert.equal((await NewsletterCampaign.findById(draftId).lean()).status, 'draft');
    await refused(campaignService.sendNow(draftId, { kick: false }));
    await refused(campaignService.schedule(draftId, new Date(Date.now() + 3600 * 1000)));
    await refused(campaignService.remove(draftId));
    await refused(campaignService.duplicate(draftId));
    const draft = await NewsletterCampaign.findById(draftId).lean();
    assert.equal(draft.status, 'draft', 'nothing changed');
    assert.equal(await NewsletterCampaign.countDocuments({}), 2, 'no copy was made, nothing deleted');

    // Live steps (series on): pause / cancel; a paused one: resume.
    const on = await save({ enabled: true, version: off.automation.version, steps: off.automation.steps });
    const [liveId, secondId] = on.automation.steps.map((s) => s.id);
    assert.equal((await NewsletterCampaign.findById(liveId).lean()).status, 'sending');
    await refused(campaignService.pause(liveId));
    await refused(campaignService.cancel(liveId));
    // The generic campaign PATCH cannot edit a step either: it would skip the
    // series checks (empty subject, an image still uploading).
    await refused(campaignService.update(liveId, { subject: '' }));
    await refused(campaignService.update(draftId, { content: 'changed' }));
    assert.equal((await NewsletterCampaign.findById(liveId).lean()).subject, STEP().subject);
    await NewsletterCampaign.updateOne({ _id: secondId }, { $set: { status: 'paused', pauseReason: 'smtp_errors' } });
    await refused(campaignService.resume(secondId, { kick: false }));
    await refused(campaignService.cancel(secondId));
    assert.equal((await NewsletterCampaign.findById(liveId).lean()).status, 'sending');
    assert.equal((await NewsletterCampaign.findById(secondId).lean()).status, 'paused');
    // The message is the readable one the admin UI shows.
    await assert.rejects(campaignService.pause(liveId), (e) => e.message === campaignService.AUTOMATION_STEP_MSG);
    assert.equal(outbox.length, 0);
  });

  it('the series keeps working through its own paths: save, tick, resumeStep, test send', async () => {
    const r = await save({ enabled: true, steps: [STEP({ subject: 'Hello' })] });
    const id = r.automation.steps[0].id;
    const sub = await addSubscriber();
    await automationService.enroll(sub);
    await minute(new Date());
    assert.deepEqual(subjects(), ['Hello']);
    await NewsletterCampaign.updateOne({ _id: id }, { $set: { status: 'paused', pauseReason: 'smtp_errors' } });
    const resumed = await automationService.resumeStep(id, { kick: false });
    assert.equal(resumed.status, 'sending');
    const t = await automationService.testStep(id, ['qa@example.com']);
    assert.deepEqual(t.sent, ['qa@example.com']);
    const off = await save({ enabled: false, version: (await automationService.getWelcome()).automation.version, steps: [] });
    assert.equal(off.automation.steps.length, 0);
    assert.equal((await NewsletterCampaign.findById(id).lean()).status, 'canceled', 'removing a step still cancels it');
  });

  it('regular campaigns are not affected', async () => {
    await addSubscriber();
    const c = await campaignService.create({ subject: 'S', content: 'C' });
    const copy = await campaignService.duplicate(c._id);
    await campaignService.remove(copy._id);
    const sending = await campaignService.sendNow(c._id, { kick: false });
    assert.equal(sending.status, 'sending');
    assert.equal((await campaignService.pause(c._id)).status, 'paused');
    assert.equal((await campaignService.resume(c._id, { kick: false })).status, 'sending');
    assert.equal((await campaignService.cancel(c._id)).status, 'canceled');
  });
});

// ─── pending image uploads ──────────────────────────────────────────────────

describe('an image still uploading is never sent', () => {
  const PLACEHOLDER = '![Uploading chart.png...]()';

  it('turning on (or saving while on) refuses a step with an upload placeholder', async () => {
    await rejects(
      save({ enabled: true, steps: [STEP(), STEP({ delayDays: 2, content: `Intro\n\n${PLACEHOLDER}` })] }),
      { status: 400, code: 'pending_upload' }
    );
    await assert.rejects(
      save({ enabled: true, steps: [STEP({ content: PLACEHOLDER })] }),
      (e) => e.extra && e.extra.step === 0 && /^Email 1: an image is still uploading\./.test(e.message)
    );
    assert.equal(await NewsletterCampaign.countDocuments({}), 0, 'nothing was saved');
    // While off, a draft may still hold one (the editor saves mid-upload).
    const off = await save({ enabled: false, steps: [STEP({ content: `Intro\n\n${PLACEHOLDER}` })] });
    assert.equal(off.automation.steps.length, 1);
  });

  it('send now and the worker refuse a campaign whose content still holds a placeholder', async () => {
    await addSubscriber();
    const c = await campaignService.create({ subject: 'S', content: `Intro\n\n${PLACEHOLDER}` });
    await rejects(campaignService.sendNow(c._id, { kick: false }), { status: 400, code: 'pending_upload' });
    const problem = await campaignService.checkSendable(c);
    assert.deepEqual(problem, { code: 'pending_upload', error: 'An image is still uploading. Wait for it to finish, then try again.' });
    // Scheduled before the upload started, edited mid-upload, due now: back to draft.
    await campaignService.update(c._id, { content: 'Ready' });
    await campaignService.schedule(c._id, new Date(Date.now() + 2 * 60 * 1000));
    await campaignService.update(c._id, { content: `Ready\n\n${PLACEHOLDER}` });
    await sender.tick({ now: new Date(Date.now() + 3 * 60 * 1000) });
    const after = await NewsletterCampaign.findById(c._id).lean();
    assert.equal(after.status, 'draft');
    assert.equal(after.pauseReason, 'pending_upload');
    assert.equal(outbox.length, 0);
    // The editor shows it as a warning too.
    assert.ok((await campaignService.warningsFor(after)).includes('pending_upload'));
  });
});

// ─── HTTP (BLOCK D) ─────────────────────────────────────────────────────────

describe('admin HTTP API', () => {
  let server;
  let base;

  before(async () => {
    const adminRouter = require(path.join(SRC, 'routes/adminRoutes'));
    const controller = require(path.join(SRC, 'controllers/newsletterAutomationController'));
    const handlers = new Set(Object.values(controller));
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use((req, res, next) => {
      req.user = { userId: '507f191e810c19729de860ea', email: 'admin@x.co' };
      next();
    });
    const r = express.Router();
    require(path.join(SRC, 'middleware/validateIdParams'))(r);
    let mounted = 0;
    for (const layer of adminRouter.stack) {
      if (!layer.route) continue;
      const handles = layer.route.stack.map((s) => s.handle);
      const handler = handles[handles.length - 1];
      if (!handlers.has(handler)) continue;
      for (const m of Object.keys(layer.route.methods)) {
        r[m](layer.route.path, handler);
        mounted += 1;
      }
    }
    assert.equal(mounted, 4, 'every BLOCK D route is mounted from the real admin router');
    app.use('/api/admin', r);
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  async function call(method, url, body) {
    const res = await fetch(`${base}/api/admin${url}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  }

  async function waitFor(fn, ms = 3000) {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error('timed out');
      await sleep(20);
    }
  }

  it('GET, PUT (audited), sendable errors with the step index', async () => {
    const g = await call('GET', '/newsletter/automations/welcome');
    assert.equal(g.status, 200);
    assert.equal(g.body.automation.enabled, false);

    const badPut = await call('PUT', '/newsletter/automations/welcome', { enabled: true, steps: [STEP(), STEP({ content: ' ' })] });
    assert.equal(badPut.status, 400);
    assert.equal(badPut.body.code, 'empty_content');
    assert.equal(badPut.body.step, 1);

    const p = await call('PUT', '/newsletter/automations/welcome', { enabled: true, steps: [STEP(), STEP({ delayDays: 2 })] });
    assert.equal(p.status, 200);
    assert.equal(p.body.automation.steps.length, 2);
    assert.equal(p.body.automation.steps[0].status, 'sending');
    const log = await waitFor(() => AdminAuditLog.findOne({ action: AUDIT.NEWSLETTER_AUTOMATION_UPDATE }).lean());
    assert.equal(log.targetType, 'newsletter');

    const stale = await call('PUT', '/newsletter/automations/welcome', { enabled: false, steps: [], version: 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'version_conflict');
    assert.equal(stale.body.version, p.body.automation.version);
  });

  it('test send of a step uses unsaved edits; unknown and invalid ids answer 404 / 400', async () => {
    const p = await call('PUT', '/newsletter/automations/welcome', { enabled: false, steps: [STEP({ subject: 'Saved' })] });
    const id = p.body.automation.steps[0].id;
    const t = await call('POST', `/newsletter/automations/welcome/steps/${id}/test`, {
      emails: ['me@example.com'],
      subject: 'Unsaved subject',
    });
    assert.equal(t.status, 200);
    assert.deepEqual(t.body.sent, ['me@example.com']);
    assert.equal(outbox.at(-1).subject, '[Test] Unsaved subject');
    const other = await NewsletterCampaign.create({ subject: 'x', content: 'y' });
    const nf = await call('POST', `/newsletter/automations/welcome/steps/${other._id}/test`, { emails: ['me@example.com'] });
    assert.equal(nf.status, 404);
    const bad = await call('POST', '/newsletter/automations/welcome/steps/not-an-id/test', { emails: ['me@example.com'] });
    assert.equal(bad.status, 400);
  });

  it('resume answers 409 while the series is off', async () => {
    const p = await call('PUT', '/newsletter/automations/welcome', { enabled: false, steps: [STEP()] });
    const r = await call('POST', `/newsletter/automations/welcome/steps/${p.body.automation.steps[0].id}/resume`);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'series_off');
  });
});
