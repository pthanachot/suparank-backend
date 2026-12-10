/**
 * Welcome series (the one newsletter automation): enrollment, the per-minute
 * tick that queues each person's next email, and the admin read/save.
 *
 * Design (nl-fix/SPEC-2.md F4): every step IS a NewsletterCampaign with
 * `kind: 'automation'`. While the series is on, a step campaign is `sending`
 * with `materializedAt` set, so the send worker (./sender.js) never builds an
 * audience for it and never finishes it. This module adds one queued
 * NewsletterSend row per person when their step is due; the worker then
 * renders, tracks, throttles and counts it like any other issue.
 *
 * Timing: `delayDays` is days after signup (enrolledAt). Steps are in
 * non-decreasing delay order. A person who falls behind (the series was off
 * for a while) keeps at least the planned gap between two emails, so they are
 * never sent the rest of the series in one burst.
 *
 * Order: emails reach a person in series order. Only a step whose campaign is
 * `sending` gets rows. People whose next step is paused (kill switch, postal
 * address, the circuit breaker) or not live wait at that step. Someone whose
 * earlier email is still queued (its step was paused after it was queued)
 * waits until it went out, then keeps the planned gap after it.
 *
 * Concurrency: the cron tick, the in-process kick after a signup and a second
 * server instance may all run tick() at once. A row is inserted first (the
 * unique (campaignId, subscriberId) index makes a second insert a no-op) and
 * the enrollment then advances with one conditional update on its current
 * step and `rev`, so a step is queued at most once and never lost. A save
 * that re-points people bumps their `rev`: a tick that read the old steps
 * stops (series version check) or cannot advance them, and takes back the
 * row it just queued.
 */
const mongoose = require('mongoose');
const NewsletterAutomation = require('../../models/NewsletterAutomation');
const NewsletterAutomationEnrollment = require('../../models/NewsletterAutomationEnrollment');
const NewsletterCampaign = require('../../models/NewsletterCampaign');
const NewsletterSend = require('../../models/NewsletterSend');
const NewsletterSubscriber = require('../../models/NewsletterSubscriber');
const settingsService = require('./settingsService');
const campaignService = require('./campaignService');

const { NewsletterError, SENDABLE_MESSAGES } = campaignService;
const { MAX_STEPS, MAX_DELAY_DAYS } = NewsletterAutomation;

// Resolved per call so require.cache fakes (tests) apply.
const systemSettings = () => require('../systemSettingsService');
const render = () => require('./render');

const KEY = 'welcome';
const DAY = 24 * 60 * 60 * 1000;
const BATCH = 500;
const KICK_DEBOUNCE_MS = 2000;
// A worker-made pause the tick undoes on its own once the cause is fixed.
const SELF_HEALING_PAUSES = ['email_disabled', 'missing_postal_address'];
// Someone whose earlier email has not gone out yet is looked at again after this.
const HOLD_RETRY_MS = 5 * 60 * 1000;
// Sending a few minutes late (throttle, cron minute) is not a burst: only a
// gap short by more than this pushes the next email back.
const GAP_SLACK_MS = 60 * 60 * 1000;

const iso = (d) => (d ? new Date(d).toISOString() : null);

function emailDisabled() {
  try {
    const s = systemSettings().getSettings() || {};
    return s.emailNotificationsEnabled === false;
  } catch {
    return false;
  }
}

function bad(message, code = 'invalid_input', extra) {
  return new NewsletterError(400, message, code, extra);
}

let indexesReady = null;
/** The unique indexes ARE the idempotency guarantees: wait for them once. */
function ensureIndexes() {
  if (!indexesReady) {
    indexesReady = Promise.all([NewsletterAutomationEnrollment.init(), NewsletterAutomation.init()]).catch((err) => {
      indexesReady = null;
      throw err;
    });
  }
  return indexesReady;
}

async function findAutomation() {
  return NewsletterAutomation.findOne({ key: KEY }).lean();
}

async function ensureAutomation() {
  await ensureIndexes();
  try {
    return await NewsletterAutomation.findOneAndUpdate(
      { key: KEY },
      { $setOnInsert: { enabled: false, steps: [], version: 1 } },
      { upsert: true, new: true }
    ).lean();
  } catch (err) {
    // Two first saves raced on the upsert: the other one created it.
    if (err && err.code === 11000) return findAutomation();
    throw err;
  }
}

// ─── pure helpers (exported for tests) ──────────────────────────────────────

/**
 * Where a person waiting for OLD step `k` continues after the steps were
 * edited. They have received old[0..k-1]. They continue right after the last
 * of those that is still in the series (steps added before that point are
 * skipped for them: they would arrive out of order), or at the start when
 * none is left.
 */
function remapCursor(oldIds, newIds, k) {
  const received = new Set(oldIds.slice(0, Math.max(0, k)).map(String));
  let last = -1;
  newIds.forEach((id, j) => {
    if (received.has(String(id))) last = j;
  });
  return last + 1;
}

/**
 * When step k+1 is due for someone enrolled at `enrolledAt`, after step k
 * went out `now`: the planned day, but never sooner than the planned gap
 * between the two steps.
 */
function nextDueAt(enrolledAt, steps, k, now) {
  const d0 = steps[k].delayDays;
  const d1 = steps[k + 1].delayDays;
  const byPlan = new Date(enrolledAt).getTime() + d1 * DAY;
  const byGap = now.getTime() + Math.max(0, d1 - d0) * DAY;
  return new Date(Math.max(byPlan, byGap));
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function cleanLine(v, label, max, at) {
  if (v == null) return '';
  if (typeof v !== 'string') throw bad(`${at}: ${label} must be text.`);
  if (v.length > max) throw bad(`${at}: ${label} must be ${max} characters or less.`);
  if (/[\r\n]/.test(v)) throw bad(`${at}: ${label} must be one line.`);
  return v;
}

/**
 * Validate the steps of a PUT. -> [{ id|null, delayDays, subject, preheader,
 * content, trackOpens?, trackClicks? }]. Throws 400 invalid_input.
 */
function cleanSteps(input) {
  if (input == null) return [];
  if (!Array.isArray(input)) throw bad('Steps must be a list.');
  if (input.length > MAX_STEPS) throw bad(`The series can have ${MAX_STEPS} emails at most.`);
  const seen = new Set();
  let prevDelay = 0;
  return input.map((raw, i) => {
    const at = `Email ${i + 1}`;
    if (!isObj(raw)) throw bad(`${at} is not valid.`);
    let id = null;
    if (raw.id != null && raw.id !== '') {
      if (typeof raw.id !== 'string' || !/^[a-f0-9]{24}$/i.test(raw.id)) throw bad(`${at} has an invalid id.`);
      id = raw.id.toLowerCase();
      if (seen.has(id)) throw bad(`${at} appears twice in the series.`);
      seen.add(id);
    }
    const delay = raw.delayDays;
    if (typeof delay !== 'number' || !Number.isInteger(delay) || delay < 0 || delay > MAX_DELAY_DAYS) {
      throw bad(`${at}: the delay must be a whole number of days from 0 to ${MAX_DELAY_DAYS}.`, 'invalid_input', { step: i });
    }
    if (i > 0 && delay < prevDelay) {
      throw bad(`${at} is set to send before the email above it. Order the emails by day.`, 'invalid_order', { step: i });
    }
    prevDelay = delay;
    const content = raw.content == null ? '' : raw.content;
    if (typeof content !== 'string') throw bad(`${at}: the content must be text.`);
    if (content.length > 200000) throw bad(`${at}: the content must be 200,000 characters or less.`);
    const step = {
      id,
      delayDays: delay,
      subject: cleanLine(raw.subject, 'the subject', 200, at),
      preheader: cleanLine(raw.preheader, 'the preview text', 200, at),
      content,
    };
    for (const k of ['trackOpens', 'trackClicks']) {
      if (raw[k] != null) {
        if (typeof raw[k] !== 'boolean') throw bad(`${at}: ${k} must be true or false.`);
        step[k] = raw[k];
      }
    }
    return step;
  });
}

function stepName(i) {
  return `Welcome series: email ${i + 1}`;
}

// ─── enrollment ─────────────────────────────────────────────────────────────

let autoKick = true;
let kickTimer = null;

/** Queue due steps and send soon after a signup, instead of at the next cron minute. */
function kickSoon() {
  if (!autoKick || kickTimer) return;
  kickTimer = setTimeout(() => {
    kickTimer = null;
    Promise.resolve()
      .then(() => tick())
      .then(() => require('./sender').tick())
      .catch((err) => console.error('[newsletter] welcome series kick failed:', err && err.message));
  }, KICK_DEBOUNCE_MS);
  if (typeof kickTimer.unref === 'function') kickTimer.unref();
}

/** Test hook: turn the post-signup kick off (tests drive tick() themselves). */
function _setAutoKick(on) {
  autoKick = Boolean(on);
  if (!autoKick && kickTimer) {
    clearTimeout(kickTimer);
    kickTimer = null;
  }
}

/**
 * Put a newly subscribed person into the welcome series. Called by
 * subscriberService when someone confirms (double opt-in) or subscribes with
 * double opt-in off. Idempotent: a person enters the series once.
 * -> { seriesOn, enrolled }. `seriesOn` true means the series replaces the
 * single welcome email from settings.
 */
async function enroll(subscriber, { now } = {}) {
  const auto = await findAutomation();
  const seriesOn = Boolean(auto && auto.enabled && auto.steps && auto.steps.length > 0);
  if (!seriesOn || !subscriber || !subscriber._id) return { seriesOn, enrolled: false };
  if (subscriber.status && subscriber.status !== 'subscribed') return { seriesOn, enrolled: false };
  await ensureIndexes();
  const at = now ? new Date(now) : new Date();
  try {
    await NewsletterAutomationEnrollment.create({
      automationId: auto._id,
      subscriberId: subscriber._id,
      step: 0,
      status: 'active',
      enrolledAt: at,
      nextAt: new Date(at.getTime() + auto.steps[0].delayDays * DAY),
    });
  } catch (err) {
    if (err && err.code === 11000) return { seriesOn, enrolled: false, already: true };
    throw err;
  }
  if (auto.steps[0].delayDays === 0) kickSoon();
  return { seriesOn, enrolled: true };
}

// ─── tick ───────────────────────────────────────────────────────────────────

/**
 * Series on: undo pauses whose cause is gone. A pause with no reason is the
 * series' own "off" (a save that turned it on raced a tick that read it off),
 * so it goes too. smtp_errors waits for the admin.
 */
async function healPausedSteps(auto, settings) {
  const ids = auto.steps.map((s) => s.campaignId);
  const reasons = [''];
  if (!emailDisabled()) reasons.push('email_disabled');
  if (String(settings.postalAddress || '').trim()) reasons.push('missing_postal_address');
  if (!ids.length) return 0;
  const r = await NewsletterCampaign.updateMany(
    { _id: { $in: ids }, kind: 'automation', status: 'paused', pauseReason: { $in: reasons } },
    // materializedAt is set from creation, so the worker never builds an
    // audience for a step.
    { $set: { status: 'sending', pausedAt: null, pauseReason: '', failureStreak: 0, rejectStreak: 0 } }
  );
  return r.modifiedCount || 0;
}

/**
 * Series off: a step that is `sending` again (resumed or sent through the
 * regular campaign routes, or a save that turned the series off raced a tick)
 * goes back to paused, so nothing queued goes out while the series is off.
 */
async function holdStepsWhileOff(auto, now) {
  const ids = (auto.steps || []).map((s) => s.campaignId);
  if (!ids.length) return 0;
  const r = await NewsletterCampaign.updateMany(
    { _id: { $in: ids }, kind: 'automation', status: 'sending' },
    { $set: { status: 'paused', pausedAt: now, pauseReason: '' } }
  );
  return r.modifiedCount || 0;
}

/**
 * What the tick does at each step: 'live' (sending: queue into it), 'hold'
 * (paused, draft, scheduled: people wait at it) or 'skip' (gone, canceled or
 * not a step campaign: people pass over it).
 */
function stepStates(steps, campaigns) {
  const statusById = new Map(campaigns.filter((c) => c.kind === 'automation').map((c) => [String(c._id), c.status]));
  return steps.map((s) => {
    const status = statusById.get(String(s.campaignId));
    if (status === 'sending') return 'live';
    if (!status || status === 'canceled' || status === 'sent') return 'skip';
    return 'hold';
  });
}

/** Query value matching an enrollment's `rev` (0 also matches rows from before the field existed). */
const revMatch = (rev) => (rev ? rev : { $in: [null, 0] });

/**
 * One pass: queue the next email for every enrollment that is due (up to
 * 500), exit people who left the list, complete people at the end, and undo
 * self-healing pauses on the step campaigns. While the series is off it only
 * keeps the step campaigns paused.
 * -> { enrolled, queued, completed, exited, resumed, held, paused } where
 * `enrolled` is the number of enrollments that moved on this pass and `held`
 * the number that wait for an earlier email or the planned gap.
 */
async function tick({ now: nowIn } = {}) {
  const now = nowIn ? new Date(nowIn) : new Date();
  const result = { enrolled: 0, queued: 0, completed: 0, exited: 0, resumed: 0, held: 0, paused: 0 };
  const auto = await findAutomation();
  if (!auto || !auto.steps || !auto.steps.length) return result;
  if (!auto.enabled) {
    result.paused = await holdStepsWhileOff(auto, now);
    return result;
  }
  const settings = await settingsService.getSettings();
  result.resumed = await healPausedSteps(auto, settings);

  const steps = auto.steps;
  const campaigns = await NewsletterCampaign.find({ _id: { $in: steps.map((s) => s.campaignId) } })
    .select('_id status kind')
    .lean();
  const state = stepStates(steps, campaigns);
  // People at a held step are not read at all: they wait without taking
  // places in the batch.
  const movable = state.map((s, i) => (s === 'hold' ? -1 : i)).filter((i) => i >= 0);

  const due = await NewsletterAutomationEnrollment.find({
    automationId: auto._id,
    status: 'active',
    nextAt: { $lte: now },
    $or: [{ step: { $in: movable } }, { step: { $gte: steps.length } }],
  })
    .sort({ nextAt: 1, _id: 1 })
    .limit(BATCH)
    .lean();
  if (!due.length) return result;
  // A save after the series was read above may have re-pointed people to new
  // step indexes: stop, the next pass starts from the new steps.
  const fresh = await NewsletterAutomation.findById(auto._id).select('version').lean();
  if (!fresh || fresh.version !== auto.version) return result;

  const subIds = due.map((e) => e.subscriberId);
  const [subs, rows] = await Promise.all([
    NewsletterSubscriber.find({ _id: { $in: subIds } }).select('_id email status').lean(),
    NewsletterSend.find({
      subscriberId: { $in: subIds },
      campaignId: { $in: steps.map((s) => s.campaignId) },
      status: { $in: ['queued', 'sending', 'sent'] },
    })
      .select('subscriberId campaignId status sentAt')
      .lean(),
  ]);
  const byId = new Map(subs.map((s) => [String(s._id), s]));
  const indexOf = new Map(steps.map((s, i) => [String(s.campaignId), i]));
  const history = new Map(); // subscriberId -> [{ i, pending, sentAt }]
  for (const row of rows) {
    const i = indexOf.get(String(row.campaignId));
    if (i == null) continue;
    const key = String(row.subscriberId);
    if (!history.has(key)) history.set(key, []);
    history.get(key).push({ i, pending: row.status !== 'sent', sentAt: row.sentAt });
  }
  const added = new Map(); // campaignId -> rows queued this pass

  for (const e of due) {
    try {
      const sub = byId.get(String(e.subscriberId));
      if (!sub || sub.status !== 'subscribed') {
        const r = await NewsletterAutomationEnrollment.updateOne(
          { _id: e._id, status: 'active' },
          { $set: { status: 'exited', exitReason: sub ? sub.status : 'deleted', exitedAt: now, nextAt: null } }
        );
        if (r.modifiedCount) {
          result.exited += 1;
          result.enrolled += 1;
        }
        continue;
      }
      const k = e.step;
      const guard = { _id: e._id, status: 'active', step: k, rev: revMatch(e.rev) };
      if (k >= steps.length) {
        const r = await NewsletterAutomationEnrollment.updateOne(guard, { $set: { status: 'completed', completedAt: now, nextAt: null } });
        if (r.modifiedCount) result.completed += 1;
        continue;
      }
      const live = state[k] === 'live';
      if (live) {
        const mine = history.get(String(sub._id)) || [];
        // An earlier email of theirs is still waiting (its step was paused
        // after it was queued): it goes first.
        if (mine.some((h) => h.i < k && h.pending && state[h.i] !== 'skip')) {
          await NewsletterAutomationEnrollment.updateOne(guard, { $set: { nextAt: new Date(now.getTime() + HOLD_RETRY_MS) } });
          result.held += 1;
          continue;
        }
        // That earlier email went out late: keep the planned gap after it.
        const prev = mine.filter((h) => h.i < k && h.sentAt).sort((a, b) => b.i - a.i)[0];
        if (prev) {
          const gap = Math.max(0, steps[k].delayDays - steps[prev.i].delayDays) * DAY;
          const floor = new Date(prev.sentAt).getTime() + gap;
          if (floor > now.getTime() + GAP_SLACK_MS) {
            await NewsletterAutomationEnrollment.updateOne(guard, { $set: { nextAt: new Date(floor) } });
            result.held += 1;
            continue;
          }
        }
      }
      const cid = String(steps[k].campaignId);
      let inserted = false;
      if (live) {
        try {
          await NewsletterSend.create({ campaignId: steps[k].campaignId, subscriberId: sub._id, email: sub.email, status: 'queued' });
          inserted = true;
        } catch (err) {
          // Already queued by a racing tick (or an earlier pass that stopped
          // before advancing): the row exists, which is all we need.
          if (!(err && err.code === 11000)) throw err;
        }
      }
      const last = k + 1 >= steps.length;
      const set = last
        ? { step: k + 1, status: 'completed', completedAt: now, nextAt: null }
        : { step: k + 1, nextAt: nextDueAt(e.enrolledAt, steps, k, now) };
      if (live) set.lastQueuedAt = now;
      const r = await NewsletterAutomationEnrollment.updateOne(guard, { $set: set });
      let keep = inserted;
      if (inserted && !r.modifiedCount) {
        // The enrollment moved under us. A racing tick that advanced it (same
        // rev) relied on this row: keep it. Erased (enrollment gone) or
        // re-pointed by a save (new rev): take the row back, the next pass
        // queues what is really next for them.
        const cur = await NewsletterAutomationEnrollment.findById(e._id).select('rev').lean();
        if (!cur) {
          await NewsletterSend.deleteOne({ campaignId: steps[k].campaignId, subscriberId: sub._id });
          keep = false;
        } else if ((cur.rev || 0) !== (e.rev || 0)) {
          const d = await NewsletterSend.deleteOne({ campaignId: steps[k].campaignId, subscriberId: sub._id, status: 'queued' });
          keep = !d.deletedCount;
        }
      }
      if (keep) {
        result.queued += 1;
        added.set(cid, (added.get(cid) || 0) + 1);
      }
      if (r.modifiedCount) {
        result.enrolled += 1;
        if (last) result.completed += 1;
      }
    } catch (err) {
      console.error('[newsletter] welcome series step failed:', err && err.message);
    }
  }
  for (const [cid, n] of added) {
    await NewsletterCampaign.updateOne({ _id: cid }, { $inc: { recipientCount: n } });
  }
  return result;
}

// ─── admin read ─────────────────────────────────────────────────────────────

async function enrollmentCounts(automationId) {
  const out = { active: 0, completed: 0, exited: 0 };
  const waiting = new Map();
  if (!automationId) return { counts: out, waiting };
  const rows = await NewsletterAutomationEnrollment.aggregate([
    { $match: { automationId } },
    { $group: { _id: { status: '$status', step: { $cond: [{ $eq: ['$status', 'active'] }, '$step', null] } }, n: { $sum: 1 } } },
  ]);
  for (const r of rows) {
    if (r._id.status in out) out[r._id.status] += r.n;
    if (r._id.status === 'active') waiting.set(r._id.step, (waiting.get(r._id.step) || 0) + r.n);
  }
  return { counts: out, waiting };
}

/**
 * Admin view. -> { automation: { enabled, version, enabledAt, updatedAt,
 * updatedBy, steps: [{ id, delayDays, subject, preheader, content, trackOpens,
 * trackClicks, status, pauseReason, waiting, stats }] }, enrollments:
 * { active, completed, exited }, setup: { postalAddress, emailEnabled,
 * legacyWelcomeEnabled } }
 */
async function getWelcome() {
  const [auto, settings] = await Promise.all([findAutomation(), settingsService.getSettings()]);
  const steps = (auto && auto.steps) || [];
  const ids = steps.map((s) => s.campaignId);
  const [campaigns, statsMap, enr] = await Promise.all([
    ids.length ? NewsletterCampaign.find({ _id: { $in: ids } }).lean() : [],
    campaignService.statsByCampaign(ids),
    enrollmentCounts(auto ? auto._id : null),
  ]);
  const byId = new Map(campaigns.map((c) => [String(c._id), c]));
  const outSteps = [];
  steps.forEach((s, i) => {
    const c = byId.get(String(s.campaignId));
    // A step canceled or deleted outside the series is no longer in it: the
    // next save drops it (it is not sent back), instead of failing.
    if (!c || c.kind !== 'automation' || c.status === 'canceled') return;
    outSteps.push({
      id: String(c._id),
      delayDays: s.delayDays,
      subject: c.subject || '',
      preheader: c.preheader || '',
      content: c.content || '',
      trackOpens: c.trackOpens !== false,
      trackClicks: c.trackClicks !== false,
      status: c.status,
      pauseReason: c.pauseReason || '',
      pausedAt: iso(c.pausedAt),
      waiting: enr.waiting.get(i) || 0,
      stats: statsMap.get(String(c._id)) || campaignService.emptyStats(),
    });
  });
  return {
    automation: {
      enabled: Boolean(auto && auto.enabled),
      version: (auto && auto.version) || 1,
      enabledAt: iso(auto && auto.enabledAt),
      updatedAt: iso(auto && auto.updatedAt),
      updatedBy: (auto && auto.updatedBy) || '',
      steps: outSteps,
    },
    enrollments: enr.counts,
    setup: {
      postalAddress: Boolean(String(settings.postalAddress || '').trim()),
      emailEnabled: !emailDisabled(),
      legacyWelcomeEnabled: Boolean(settings.welcome && settings.welcome.enabled),
    },
  };
}

// ─── admin save ─────────────────────────────────────────────────────────────

/**
 * Re-point active enrollments after steps were added, removed, reordered or
 * re-timed. Each person's next email is due on its planned day after signup,
 * but never sooner than the planned gap after the last email they were sent
 * (`lastQueuedAt`), the same rule as nextDueAt. `rev` is bumped so a tick that
 * read the old steps cannot advance them.
 */
async function remapEnrollments(automationId, oldIds, newSteps, now) {
  const newIds = newSteps.map((s) => String(s.campaignId));
  const len = newSteps.length;
  const branches = [];
  for (let k = 0; k <= oldIds.length; k += 1) {
    const j = remapCursor(oldIds, newIds, k);
    branches.push({ case: k === oldIds.length ? { $gte: ['$step', k] } : { $eq: ['$step', k] }, then: j });
  }
  const delaysMs = newSteps.map((s) => s.delayDays * DAY);
  // The planned gap before step j: after the email above it (after signup for the first).
  const gapsMs = delaysMs.map((d, j) => Math.max(0, d - (j > 0 ? delaysMs[j - 1] : 0)));
  const done = { $gte: ['$step', len] };
  const byPlan = { $add: ['$enrolledAt', { $arrayElemAt: [{ $literal: delaysMs }, '$step'] }] };
  // null when nothing was queued yet ($add of null is null), and $max skips nulls.
  const byGap = { $add: ['$lastQueuedAt', { $arrayElemAt: [{ $literal: gapsMs }, '$step'] }] };
  await NewsletterAutomationEnrollment.updateMany({ automationId, status: 'active' }, [
    { $set: { step: { $switch: { branches, default: '$step' } }, rev: { $add: [{ $ifNull: ['$rev', 0] }, 1] } } },
    {
      $set: {
        status: { $cond: [done, 'completed', '$status'] },
        completedAt: { $cond: [done, now, '$completedAt'] },
        nextAt: { $cond: [done, null, { $max: [byPlan, byGap] }] },
      },
    },
  ]);
}

function sameStructure(a, b) {
  if (a.length !== b.length) return false;
  return a.every((s, i) => String(s.campaignId) === String(b[i].campaignId) && s.delayDays === b[i].delayDays);
}

/**
 * Save the series: create, edit, reorder and remove steps, and turn it on or
 * off. Body `{ enabled, steps: [{ id?, delayDays, subject, preheader,
 * content, trackOpens?, trackClicks? }], version? }`.
 *   - on: needs >= 1 step, the postal address, and a subject and content on
 *     every step (400 with the sendable code and `step`). Step campaigns go
 *     to `sending` (materializedAt, startedAt, sender snapshot).
 *   - off: step campaigns go to `paused` (pauseReason ''). Enrollments stay.
 *   - a removed step's campaign is canceled, with its queued rows.
 * -> { result: getWelcome(), meta } (meta for the audit trail).
 */
async function saveWelcome(input, { by = '', now = new Date() } = {}) {
  const body = isObj(input) ? input : {};
  if (typeof body.enabled !== 'boolean') throw bad('enabled must be true or false.');
  const enabled = body.enabled;
  const steps = cleanSteps(body.steps);
  let version = null;
  if (body.version != null) {
    version = Number(body.version);
    if (!Number.isInteger(version)) throw bad('version must be a whole number.');
  }
  const settings = await settingsService.getSettings();
  if (enabled) {
    if (!steps.length) throw bad('Add at least one email before you turn on the series.', 'no_steps');
    if (!String(settings.postalAddress || '').trim()) {
      throw bad(SENDABLE_MESSAGES.missing_postal_address, 'missing_postal_address');
    }
    steps.forEach((s, i) => {
      if (!s.subject.trim()) throw bad(`Email ${i + 1}: add a subject line first.`, 'missing_subject', { step: i });
      if (!s.content.trim()) throw bad(`Email ${i + 1}: write the email content first.`, 'empty_content', { step: i });
      // A live step sends its content as saved: never an "Uploading..." placeholder.
      if (render().hasPendingUpload(s.content)) {
        throw bad(`Email ${i + 1}: an image is still uploading. Wait for it to finish, then try again.`, 'pending_upload', {
          step: i,
        });
      }
    });
  }

  const auto = await ensureAutomation();
  if (version != null && auto.version !== version) {
    throw new NewsletterError(409, 'The welcome series was changed in another tab. Reload to see the latest version.', 'version_conflict', {
      version: auto.version,
    });
  }
  const oldIds = (auto.steps || []).map((s) => String(s.campaignId));
  const keep = steps.filter((s) => s.id).map((s) => s.id);
  if (keep.some((id) => !oldIds.includes(id))) {
    throw bad('One of these emails is no longer in the series. Reload the page.', 'unknown_step');
  }
  if (keep.length) {
    const alive = await NewsletterCampaign.countDocuments({ _id: { $in: keep }, kind: 'automation', status: { $ne: 'canceled' } });
    if (alive !== keep.length) throw bad('One of these emails is no longer in the series. Reload the page.', 'unknown_step');
  }

  // New steps first (hidden drafts, harmless if the save stops here), then
  // the version-checked write of the series itself.
  const created = [];
  let saved;
  try {
    for (let i = 0; i < steps.length; i += 1) {
      const s = steps[i];
      if (s.id) continue;
      const doc = await NewsletterCampaign.create({
        kind: 'automation',
        status: 'draft',
        // Set from the start, even on a draft: should anything move a step to
        // `sending` outside the series, the worker still never builds an
        // audience for it (that would email the whole list).
        materializedAt: now,
        name: stepName(i),
        subject: s.subject,
        preheader: s.preheader,
        content: s.content,
        audience: { type: 'all', tags: [] },
        trackOpens: s.trackOpens ?? settings.defaultTrackOpens !== false,
        trackClicks: s.trackClicks ?? settings.defaultTrackClicks !== false,
        createdBy: by,
        updatedBy: by,
      });
      s.id = String(doc._id);
      s.created = true;
      created.push(doc._id);
    }
    const newSteps = steps.map((s) => ({ campaignId: new mongoose.Types.ObjectId(s.id), delayDays: s.delayDays }));
    saved = await NewsletterAutomation.findOneAndUpdate(
      { _id: auto._id, version: auto.version },
      {
        $set: { enabled, steps: newSteps, updatedBy: by, ...(enabled && !auto.enabled ? { enabledAt: now } : {}) },
        $inc: { version: 1 },
      },
      { new: true }
    ).lean();
    if (!saved) {
      const cur = await findAutomation();
      throw new NewsletterError(409, 'The welcome series was changed in another tab. Reload to see the latest version.', 'version_conflict', {
        version: cur ? cur.version : null,
      });
    }
  } catch (err) {
    if (created.length) {
      await NewsletterCampaign.deleteMany({ _id: { $in: created }, kind: 'automation', status: 'draft' }).catch(() => {});
    }
    throw err;
  }

  // Content of the steps that were already there.
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    if (s.created) continue;
    const set = { name: stepName(i), subject: s.subject, preheader: s.preheader, content: s.content, updatedBy: by };
    if (s.trackOpens != null) set.trackOpens = s.trackOpens;
    if (s.trackClicks != null) set.trackClicks = s.trackClicks;
    await NewsletterCampaign.updateOne(
      { _id: s.id, kind: 'automation', status: { $ne: 'canceled' } },
      { $set: set, $inc: { version: 1 } }
    );
  }

  // Removed steps: canceled, with whatever was still waiting to go out.
  const newIdSet = new Set(steps.map((s) => s.id));
  const removed = oldIds.filter((id) => !newIdSet.has(id));
  if (removed.length) {
    await NewsletterCampaign.updateMany(
      { _id: { $in: removed }, kind: 'automation', status: { $ne: 'canceled' } },
      { $set: { status: 'canceled', canceledAt: now, updatedBy: by } }
    );
    await NewsletterSend.updateMany({ campaignId: { $in: removed }, status: 'queued' }, { $set: { status: 'canceled' } });
  }

  const ids = saved.steps.map((s) => s.campaignId);
  if (ids.length && enabled) {
    // Sender identity snapshot, refreshed on every save so a settings change
    // reaches the series.
    await NewsletterCampaign.updateMany(
      { _id: { $in: ids }, kind: 'automation', status: { $ne: 'canceled' } },
      { $set: { sentFromName: settings.fromName || '', sentFromEmail: settingsService.resolveFromEmail(settings) } }
    );
    // Draft or paused by "off" (or by a cause that is fixed now) -> live.
    // A breaker pause (smtp_errors) stays until the admin resumes that step.
    await NewsletterCampaign.updateMany(
      {
        _id: { $in: ids },
        kind: 'automation',
        $or: [{ status: 'draft' }, { status: 'paused', pauseReason: { $in: ['', ...SELF_HEALING_PAUSES] } }],
      },
      [
        {
          $set: {
            status: 'sending',
            materializedAt: { $ifNull: ['$materializedAt', now] },
            startedAt: { $ifNull: ['$startedAt', now] },
            pausedAt: null,
            pauseReason: { $literal: '' },
            failureStreak: 0,
            rejectStreak: 0,
            updatedBy: { $literal: by },
          },
        },
      ]
    );
  } else if (ids.length) {
    await NewsletterCampaign.updateMany(
      { _id: { $in: ids }, kind: 'automation', status: 'sending' },
      { $set: { status: 'paused', pausedAt: now, pauseReason: '', updatedBy: by } }
    );
    // Off is the stronger reason now: these resume with the series.
    await NewsletterCampaign.updateMany(
      { _id: { $in: ids }, kind: 'automation', status: 'paused', pauseReason: { $in: SELF_HEALING_PAUSES } },
      { $set: { pauseReason: '' } }
    );
  }

  if (!sameStructure(auto.steps || [], saved.steps)) {
    await remapEnrollments(auto._id, oldIds, saved.steps, now);
  }

  const meta = {
    enabled,
    wasEnabled: Boolean(auto.enabled),
    steps: saved.steps.length,
    added: created.length,
    removed: removed.length,
    version: saved.version,
  };
  return { result: await getWelcome(), meta };
}

// ─── per-step actions ───────────────────────────────────────────────────────

async function assertStep(id) {
  const auto = await findAutomation();
  const ok = auto && (auto.steps || []).some((s) => String(s.campaignId) === String(id));
  if (!ok) throw new NewsletterError(404, 'This email is not part of the welcome series.', 'not_found');
  return auto;
}

/**
 * Test send of one step. `overrides` (unsaved editor fields) win over the
 * saved step. The step is read here, not through the regular campaign routes'
 * helpers, which may refuse automation steps.
 */
async function testStep(id, emails, { overrides } = {}) {
  await assertStep(id);
  const c = await NewsletterCampaign.findOne({ _id: id, kind: 'automation' }).select('subject preheader content').lean();
  if (!c) throw new NewsletterError(404, 'This email is not part of the welcome series.', 'not_found');
  return campaignService.testSend({ subject: c.subject || '', preheader: c.preheader || '', content: c.content || '' }, emails, {
    overrides,
  });
}

/**
 * Resume a step the circuit breaker paused (smtp_errors). Only while the
 * series is on. Done here rather than with campaignService.resume, which is
 * meant for regular campaigns. People waiting at the step move on at the next
 * tick, in order.
 */
async function resumeStep(id, { by = '', kick = true, now = new Date() } = {}) {
  const auto = await assertStep(id);
  if (!auto.enabled) {
    throw new NewsletterError(409, 'Turn on the welcome series first.', 'series_off');
  }
  if (emailDisabled()) throw new NewsletterError(400, SENDABLE_MESSAGES.email_disabled, 'email_disabled');
  const settings = await settingsService.getSettings();
  if (!String(settings.postalAddress || '').trim()) {
    throw new NewsletterError(400, SENDABLE_MESSAGES.missing_postal_address, 'missing_postal_address');
  }
  const doc = await NewsletterCampaign.findOneAndUpdate(
    { _id: id, kind: 'automation', status: 'paused' },
    [
      {
        $set: {
          status: 'sending',
          materializedAt: { $ifNull: ['$materializedAt', now] },
          pausedAt: null,
          pauseReason: { $literal: '' },
          // The admin looked at the breaker's pause and chose to go on: new streak.
          failureStreak: 0,
          rejectStreak: 0,
          updatedBy: { $literal: by },
        },
      },
    ],
    { new: true }
  ).lean();
  if (!doc) throw new NewsletterError(409, 'This email is not paused.', 'not_paused');
  if (kick) kickSoon();
  return doc;
}

module.exports = {
  enroll,
  tick,
  getWelcome,
  saveWelcome,
  testStep,
  resumeStep,
  // pure helpers (tests)
  remapCursor,
  nextDueAt,
  cleanSteps,
  _setAutoKick,
  KEY,
  DAY,
};
