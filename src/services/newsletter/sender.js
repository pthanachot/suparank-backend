/**
 * Newsletter send worker. One `tick()` per minute from the cron in index.js,
 * plus an in-process kick from campaignService.sendNow()/resume().
 *
 * A tick:
 *   1. starts due `scheduled` campaigns (re-running the sendable checks; a
 *      campaign that fails them goes back to `draft` with pauseReason = code),
 *   2. materializes the recipient rows of every `sending` campaign that has
 *      none yet (idempotent: unique (campaignId, subscriberId) index); one
 *      whose audience cannot be resolved (segment deleted, broken rules) is
 *      paused with that code as pauseReason. One bad campaign never stops
 *      the tick for the others (setAside),
 *   3. pauses everything with pauseReason 'email_disabled' when the global
 *      email kill switch is off (or 'missing_postal_address' when the footer
 *      address was cleared), and stops,
 *   4. fails stale claims (a row `sending` for 10+ min): the email may have
 *      gone out, so it is NEVER retried,
 *   5. sends up to settings.sendRatePerMinute emails in any rolling 60 s,
 *      shared across campaigns (oldest first), 3 at a time, skipping people
 *      who are no longer subscribed, and pauses a campaign (pauseReason
 *      'smtp_errors') after 10 relay failures in a row or 20 recipient
 *      rejections in a row (streaks persisted on the campaign),
 *   6. marks a campaign `sent` once no row is queued or in flight.
 *
 * Concurrency: every state change is a conditional atomic update, and a row is
 * claimed with findOneAndUpdate(queued -> sending) before its email is sent,
 * so two ticks (two instances, or the kick racing the cron) can never send the
 * same row twice; the unique index makes a second row for the same person
 * impossible. Within one process, overlapping calls return `{ busy: true }`
 * right away so the per-minute budget is not spent twice.
 */
const NewsletterCampaign = require('../../models/NewsletterCampaign');
const NewsletterSend = require('../../models/NewsletterSend');
const NewsletterSubscriber = require('../../models/NewsletterSubscriber');
const settingsService = require('./settingsService');
const links = require('./links');
const campaignService = require('./campaignService');

// Resolved per use so require.cache fakes (tests) and BE-A's module apply.
const render = () => require('./render');
const systemSettings = () => require('../systemSettingsService');
const emailService = () => require('../../utils/emailService');

const CONCURRENCY = 3;
const BREAKER_THRESHOLD = 10; // relay failures in a row (campaign.failureStreak)
const REJECT_THRESHOLD = 20; // recipient rejections in a row, any kind (campaign.rejectStreak)
const BUDGET_WINDOW_MS = 60 * 1000;
const STALE_MS = 10 * 60 * 1000;
const CHUNK = 1000;
const STATUS_RECHECK_MS = 1000;
// Same domain as the From address (newsletter@suparank.ai).
const MESSAGE_ID_DOMAIN = 'suparank.ai';
const STALE_ERROR = 'Interrupted. Not retried to avoid a duplicate email.';

let running = false;

function emailDisabled() {
  const s = systemSettings().getSettings() || {};
  return s.emailNotificationsEnabled === false;
}

function trimError(msg) {
  return String(msg || 'Send failed.').replace(/\s+/g, ' ').trim().slice(0, 500) || 'Send failed.';
}

function messageIdFor(sendId) {
  return `<${sendId}@${MESSAGE_ID_DOMAIN}>`;
}

function isDuplicateOnly(err) {
  const errs = Array.isArray(err?.writeErrors) ? err.writeErrors : [];
  if (errs.length) return errs.every((e) => (e?.code ?? e?.err?.code) === 11000);
  return err?.code === 11000;
}

async function insertChunk(docs) {
  try {
    await NewsletterSend.insertMany(docs, { ordered: false });
  } catch (err) {
    // Another tick materialized some of these rows first: fine, they exist.
    if (!isDuplicateOnly(err)) throw err;
  }
}

/**
 * Create one `queued` row per audience member. Safe to run twice at once:
 * duplicates are rejected by the unique index and ignored here.
 */
async function materialize(campaign, clock) {
  const query = await campaignService.resolveAudience(campaign.audience);
  const cursor = NewsletterSubscriber.find(query).select('_id email').sort({ _id: 1 }).lean().cursor({ batchSize: CHUNK });
  let batch = [];
  for await (const s of cursor) {
    batch.push({ campaignId: campaign._id, subscriberId: s._id, email: s.email });
    if (batch.length >= CHUNK) {
      await insertChunk(batch);
      batch = [];
    }
  }
  if (batch.length) await insertChunk(batch);
  const recipientCount = await NewsletterSend.countDocuments({ campaignId: campaign._id });
  await NewsletterCampaign.updateOne(
    { _id: campaign._id, materializedAt: null },
    { $set: { materializedAt: clock(), recipientCount } }
  );
  // Canceled while rows were being inserted: drop the ones the cancel missed.
  const cur = await NewsletterCampaign.findById(campaign._id).select('status').lean();
  if (cur && cur.status === 'canceled') {
    await NewsletterSend.updateMany({ campaignId: campaign._id, status: 'queued' }, { $set: { status: 'canceled' } });
  }
}

/**
 * One campaign failed inside a tick. A 4xx NewsletterError (its saved segment
 * was deleted, its rules are broken or too large) is about THAT campaign: it
 * is moved out of the way with the code as pauseReason, so the admin sees why
 * and the next tick does not trip on it again (scheduled -> draft, sending ->
 * paused). Anything else (an outage) is logged; the tick goes on with the
 * other campaigns either way.
 */
async function setAside(campaign, status, err, clock) {
  const id = String(campaign && campaign._id);
  try {
    if (campaignService.isClientError(err)) {
      const reason = err.code || 'invalid_audience';
      if (status === 'scheduled') {
        // On the version that failed: an edit since then (a new audience) wins.
        await NewsletterCampaign.updateOne(
          { _id: campaign._id, status: 'scheduled', ...(campaign.version != null && { version: campaign.version }) },
          { $set: { status: 'draft', scheduledAt: null, pauseReason: reason } }
        );
      } else if (status === 'sending') {
        // Nothing was sent yet (audience never resolved): back to draft so the
        // admin can pick another audience. A paused campaign cannot be edited.
        const back = await NewsletterCampaign.updateOne(
          { _id: campaign._id, status: 'sending', materializedAt: null, kind: { $ne: 'automation' } },
          { $set: { status: 'draft', startedAt: null, pauseReason: reason } }
        );
        if (!back.modifiedCount) {
          await NewsletterCampaign.updateOne(
            { _id: campaign._id, status: 'sending' },
            { $set: { status: 'paused', pausedAt: clock(), pauseReason: reason } }
          );
        }
      }
      console.warn(`[newsletter] campaign ${id} set aside (${reason}): ${err.message}`);
      return;
    }
    console.error(`[newsletter] campaign ${id} failed in the send tick:`, err && err.message);
  } catch (inner) {
    console.error(`[newsletter] could not set campaign ${id} aside:`, inner && inner.message);
  }
}

async function startDue(c, ctx) {
  const { clock, settings, result } = ctx;
  const at = clock();
  const problem = await campaignService.checkSendable(c, { settings });
  if (problem) {
    // Back to draft so the admin sees why it did not go out.
    await NewsletterCampaign.updateOne(
      { _id: c._id, status: 'scheduled', version: c.version },
      { $set: { status: 'draft', scheduledAt: null, pauseReason: problem.code } }
    );
    return;
  }
  const r = await NewsletterCampaign.updateOne(
    { _id: c._id, status: 'scheduled', version: c.version, scheduledAt: { $lte: at } },
    {
      $set: {
        status: 'sending',
        startedAt: clock(),
        pausedAt: null,
        pauseReason: '',
        failureStreak: 0,
        rejectStreak: 0,
        sentFromName: settings.fromName || '',
        sentFromEmail: settingsService.resolveFromEmail(settings),
      },
    }
  );
  if (r.modifiedCount === 1) result.started += 1;
}

async function startDueCampaigns(ctx) {
  const { clock } = ctx;
  const due = await NewsletterCampaign.find({ status: 'scheduled', scheduledAt: { $lte: clock() } })
    .sort({ scheduledAt: 1, _id: 1 })
    .limit(50)
    .lean();
  for (const c of due) {
    try {
      await startDue(c, ctx);
    } catch (err) {
      await setAside(c, 'scheduled', err, clock);
    }
  }
}

/** materialize() for one `sending` campaign; false when it was set aside instead. */
async function materializeSafely(c, clock) {
  try {
    await materialize(c, clock);
    return true;
  } catch (err) {
    await setAside(c, 'sending', err, clock);
    return false;
  }
}

/**
 * True when the relay refused the RECIPIENT (550-553 on RCPT TO, or
 * nodemailer's "all recipients were rejected"), whatever the reason. That
 * includes relay POLICY refusals ("550 5.7.1 Relaying denied", quota, sender
 * not verified) that say nothing about the mailbox.
 */
function isRecipientRejection(err) {
  if (!err) return false;
  const code = Number(err.responseCode);
  if (!(code >= 550 && code <= 553)) return false;
  return err.command === 'RCPT TO' || (Array.isArray(err.rejected) && err.rejected.length > 0) || err.code === 'EENVELOPE';
}

// RFC 3463 enhanced status code, preferably the one right after the reply
// code ("550 5.1.1 ..." or "550-5.1.1 ...").
const ENHANCED_AFTER_REPLY_RE = /\b5\d\d[\s-]+([245])\.(\d{1,3})\.(\d{1,3})\b/;
const ENHANCED_RE = /\b([245])\.(\d{1,3})\.(\d{1,3})\b/;
// Without an enhanced code: only text that clearly says the mailbox is gone.
const MAILBOX_GONE_RE = /user unknown|unknown user|no such user|does not exist|mailbox unavailable/i;
// ...and never when the text is about the relay or the sender instead.
const NOT_ABOUT_MAILBOX_RE = /relay|sender|quota|policy|authenticat|spam|blocked|blacklist|reputation/i;

function enhancedCode(text) {
  const m = ENHANCED_AFTER_REPLY_RE.exec(text) || ENHANCED_RE.exec(text);
  return m ? { cls: Number(m[1]), subject: Number(m[2]), detail: Number(m[3]) } : null;
}

/**
 * True when the relay said THIS MAILBOX does not exist, so the address must be
 * suppressed (hard bounce). Only:
 *   - enhanced code 5.1.x (bad destination mailbox / address), except 5.1.7
 *     and 5.1.8, which are about the SENDER's address;
 *   - enhanced code 5.2.1 (mailbox disabled);
 *   - no enhanced code, and the text clearly says the mailbox does not exist.
 * Everything else (5.7.x policy, 5.2.2 quota, 5.1.8 sender, a bare 550) is a
 * relay problem: it must not bounce anyone, and it counts toward the breaker.
 * A misconfigured relay would otherwise bounce the whole list permanently.
 */
function isPermanentRecipientRejection(err) {
  if (!isRecipientRejection(err)) return false;
  const text = String(err.response || err.message || '');
  const ec = enhancedCode(text);
  if (ec) {
    if (ec.cls !== 5) return false;
    if (ec.subject === 1) return ec.detail !== 7 && ec.detail !== 8;
    return ec.subject === 2 && ec.detail === 1;
  }
  return MAILBOX_GONE_RE.test(text) && !NOT_ABOUT_MAILBOX_RE.test(text);
}

/** The previous send to this person did not soft-bounce: the streak is broken. */
function softBounceStreakBroken(sub) {
  if (!(sub.softBounceCount > 0) || !sub.lastSentAt) return false;
  return !sub.lastSoftBounceAt || new Date(sub.lastSoftBounceAt) < new Date(sub.lastSentAt);
}

/**
 * Send one claimed row. Returns
 *   'sent' | 'skipped'
 *   'rejected'  the mailbox does not exist: address suppressed (hard bounce)
 *   'refused'   the relay refused the recipient for another reason (policy)
 *   'failed'    any other failure
 */
async function deliver(row, campaign, ctx) {
  const { clock, settings, sendEmail, from } = ctx;
  const markFailed = async (msg) => {
    await NewsletterSend.updateOne({ _id: row._id, status: 'sending' }, { $set: { status: 'failed', error: trimError(msg) } });
    return 'failed';
  };

  const sub = await NewsletterSubscriber.findById(row.subscriberId).lean();
  if (!sub || sub.status !== 'subscribed') {
    await NewsletterSend.updateOne(
      { _id: row._id, status: 'sending' },
      {
        $set: {
          status: 'skipped',
          error: sub ? `Not sent. The subscriber is ${sub.status}.` : 'Not sent. The subscriber was deleted.',
        },
      }
    );
    return 'skipped';
  }

  const sendId = String(row._id);
  let message;
  try {
    message = render().renderEmail({
      subject: campaign.subject,
      preheader: campaign.preheader || '',
      content: campaign.content,
      settings,
      subscriber: sub,
      links: {
        unsubscribeUrl: links.unsubscribePageUrl(sub.unsubToken, sendId),
        // "View in browser" (archive feature: render.js prints it when set).
        webVersionUrl: links.webVersionUrl(sendId),
      },
      tracking: {
        openPixelUrl: campaign.trackOpens !== false ? links.openPixelUrl(sendId) : null,
        rewriteLink: campaign.trackClicks !== false ? (u) => links.clickUrl(sendId, u) : null,
      },
    });
  } catch (err) {
    return markFailed(`Could not build the email. ${err?.message || ''}`);
  }

  const messageId = messageIdFor(sendId);
  try {
    await sendEmail({
      to: sub.email,
      subject: message.subject,
      html: message.html,
      text: message.text,
      fromName: from.name || undefined,
      fromEmail: from.email,
      replyTo: settings.replyTo || undefined,
      headers: links.listUnsubscribeHeaders(sub.unsubToken, sendId),
      messageId,
    });
  } catch (err) {
    if (isPermanentRecipientRejection(err)) {
      // The relay said this mailbox does not exist (5.1.x / 5.2.1 on RCPT).
      // That is a hard bounce: suppress the address so no later campaign
      // retries it. It only counts toward the rejection safety net.
      const at = clock();
      await NewsletterSend.updateOne(
        { _id: row._id, status: 'sending' },
        { $set: { status: 'failed', error: trimError(err.message), bouncedAt: at, bounceType: 'hard' } }
      );
      await NewsletterSubscriber.updateOne(
        { _id: sub._id, status: { $in: ['subscribed', 'pending'] } },
        { $set: { status: 'bounced', bouncedAt: at } }
      );
      return 'rejected';
    }
    await markFailed(err?.message || 'The mail server refused the message.');
    return isRecipientRejection(err) ? 'refused' : 'failed';
  }

  const sentAt = clock();
  // 'failed' too: if a stale sweep raced a very slow relay, the truth is "sent".
  await NewsletterSend.updateOne(
    { _id: row._id, status: { $in: ['sending', 'failed'] } },
    { $set: { status: 'sent', sentAt, messageId, error: '' } }
  );
  const subSet = { lastSentAt: sentAt };
  // Soft bounces count "in a row": the previous issue went out after the last
  // soft bounce and did not bounce, so start over. (Reset on THIS send's
  // acceptance alone would hide every soft bounce: each one arrives after the
  // relay accepted its email.)
  if (softBounceStreakBroken(sub)) Object.assign(subSet, { softBounceCount: 0, softBounceAt: null });
  await NewsletterSubscriber.updateOne({ _id: sub._id }, { $set: subSet });
  return 'sent';
}

/**
 * Breaker counters live on the campaign (not in one tick), so streaks add up
 * across ticks at any sendRatePerMinute. -> true when the breaker trips.
 */
async function bumpStreaks(campaignId, inc) {
  const doc = await NewsletterCampaign.findOneAndUpdate({ _id: campaignId }, { $inc: inc }, { new: true })
    .select('failureStreak rejectStreak')
    .lean();
  if (!doc) return false;
  return (doc.failureStreak || 0) >= BREAKER_THRESHOLD || (doc.rejectStreak || 0) >= REJECT_THRESHOLD;
}

async function resetStreaks(campaignId) {
  await NewsletterCampaign.updateOne(
    { _id: campaignId, $or: [{ failureStreak: { $ne: 0 } }, { rejectStreak: { $ne: 0 } }] },
    { $set: { failureStreak: 0, rejectStreak: 0 } }
  );
}

/** Spend part of the shared budget on one campaign, CONCURRENCY at a time. */
async function sendCampaign(campaign, ctx) {
  const { budget, clock, result, settings } = ctx;
  const state = { stop: false, lastCheck: Date.now(), pauseReason: null, error: null };
  const local = {
    ...ctx,
    from: {
      name: campaign.sentFromName || settings.fromName || '',
      email: campaign.sentFromEmail || settingsService.resolveFromEmail(settings),
    },
  };

  // The caller has already reserved one unit of budget (synchronously, so the
  // workers never overspend); every path that sends no email refunds it.
  const step = async () => {
    if (Date.now() - state.lastCheck >= STATUS_RECHECK_MS) {
      state.lastCheck = Date.now();
      const cur = await NewsletterCampaign.findById(campaign._id).select('status').lean();
      if (!cur || cur.status !== 'sending') {
        budget.left += 1;
        return false; // paused or canceled by an admin
      }
    }
    if (emailDisabled()) {
      budget.left += 1;
      state.pauseReason = 'email_disabled';
      return false;
    }
    const row = await NewsletterSend.findOneAndUpdate(
      { campaignId: campaign._id, status: 'queued' },
      { $set: { status: 'sending', claimedAt: clock() } },
      { sort: { _id: 1 }, new: true }
    ).lean();
    if (!row) {
      budget.left += 1;
      return false;
    }
    const outcome = await deliver(row, campaign, local);
    if (outcome === 'skipped') {
      budget.left += 1; // no email went out
      return true;
    }
    if (outcome === 'sent') {
      result.sent += 1;
      await resetStreaks(campaign._id);
      return true;
    }
    result.failed += 1;
    // 'rejected' (mailbox gone) is not a relay outage: only the rejection
    // safety net counts it. 'refused' (policy) and 'failed' are relay problems.
    const inc =
      outcome === 'rejected'
        ? { rejectStreak: 1 }
        : outcome === 'refused'
          ? { failureStreak: 1, rejectStreak: 1 }
          : { failureStreak: 1 };
    if (await bumpStreaks(campaign._id, inc)) {
      state.pauseReason = 'smtp_errors';
      return false;
    }
    return true;
  };

  const worker = async () => {
    while (!state.stop && budget.left > 0) {
      budget.left -= 1;
      try {
        if (!(await step())) state.stop = true;
      } catch (err) {
        state.stop = true;
        state.error = state.error || err;
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  if (state.pauseReason) {
    await NewsletterCampaign.updateOne(
      { _id: campaign._id, status: 'sending' },
      { $set: { status: 'paused', pausedAt: clock(), pauseReason: state.pauseReason } }
    );
  }
  if (state.error) throw state.error;
}

/** sending -> sent once every row is final. Returns true when this call did it. */
async function maybeFinish(campaignId, clock) {
  const cur = await NewsletterCampaign.findById(campaignId).select('status materializedAt kind').lean();
  if (!cur || cur.status !== 'sending' || !cur.materializedAt) return false;
  // An automation step keeps receiving rows from automationService: it is
  // never finished by running out of queued rows.
  if (cur.kind === 'automation') return false;
  const left = await NewsletterSend.exists({ campaignId, status: { $in: ['queued', 'sending'] } });
  if (left) return false;
  const recipientCount = await NewsletterSend.countDocuments({ campaignId });
  const r = await NewsletterCampaign.updateOne(
    { _id: campaignId, status: 'sending', materializedAt: { $ne: null } },
    { $set: { status: 'sent', completedAt: clock(), recipientCount } }
  );
  return r.modifiedCount === 1;
}

async function runTick({ now } = {}) {
  const offset = now ? new Date(now).getTime() - Date.now() : 0;
  const clock = () => new Date(Date.now() + offset);
  const result = { started: 0, sent: 0, failed: 0, finished: 0 };
  const settings = await settingsService.getSettings();
  const ctx = { clock, settings, result };

  // 1. Due scheduled campaigns. One bad campaign never blocks the tick: each
  // is isolated (setAside) here, in materialize and in the send loop below.
  await startDueCampaigns(ctx);

  // 2. Materialize.
  const pending = await NewsletterCampaign.find({ status: 'sending', materializedAt: null })
    .select('_id audience')
    .sort({ startedAt: 1, _id: 1 })
    .lean();
  for (const c of pending) await materializeSafely(c, clock);

  // 3. Global kill switch.
  if (emailDisabled()) {
    await NewsletterCampaign.updateMany(
      { status: 'sending' },
      { $set: { status: 'paused', pausedAt: clock(), pauseReason: 'email_disabled' } }
    );
    return result;
  }

  // 3b. Every email footer must carry the postal address (CAN-SPAM). It was
  // checked at send start, but it can be cleared in settings mid-send.
  if (!String(settings.postalAddress || '').trim()) {
    await NewsletterCampaign.updateMany(
      { status: 'sending' },
      { $set: { status: 'paused', pausedAt: clock(), pauseReason: 'missing_postal_address' } }
    );
    return result;
  }

  // 4. Stale claims: never retried.
  await NewsletterSend.updateMany(
    { status: 'sending', claimedAt: { $lt: new Date(clock().getTime() - STALE_MS) } },
    { $set: { status: 'failed', error: STALE_ERROR } }
  );

  // 5 + 6. Send, oldest campaign first. Re-query each round so a campaign
  // started mid-tick (a dropped kick) is still served this minute.
  // The budget is ROLLING: the per-minute rate minus what went out in the last
  // 60 s, so the send-now/resume kick plus the cron minute (or two server
  // instances) cannot spend the rate twice within one minute.
  const rate = Math.max(1, Math.min(1000, Number(settings.sendRatePerMinute) || 60));
  const recent = await NewsletterSend.countDocuments({
    status: 'sent',
    sentAt: { $gt: new Date(clock().getTime() - BUDGET_WINDOW_MS) },
  });
  const sendCtx = { ...ctx, budget: { left: Math.max(0, rate - recent) }, sendEmail: emailService().sendEmail };
  const visited = [];
  for (;;) {
    let c = await NewsletterCampaign.findOne({ status: 'sending', _id: { $nin: visited } })
      .sort({ startedAt: 1, _id: 1 })
      .lean();
    if (!c) break;
    visited.push(c._id);
    if (!c.materializedAt) {
      if (!(await materializeSafely(c, clock))) continue;
      c = await NewsletterCampaign.findById(c._id).lean();
      if (!c || c.status !== 'sending') continue;
    }
    try {
      if (sendCtx.budget.left > 0) await sendCampaign(c, sendCtx);
      if (await maybeFinish(c._id, clock)) result.finished += 1;
    } catch (err) {
      // Rows are claimed one at a time: nothing is lost, the next tick goes on.
      console.error(`[newsletter] sending campaign ${c._id} failed:`, err && err.message);
    }
  }
  return result;
}

/**
 * One worker pass. `now` (tests) shifts the clock used for due dates, the
 * stale cutoff and every timestamp written.
 * @returns {Promise<{ started: number, sent: number, failed: number, finished: number, busy?: true }>}
 */
async function tick({ now } = {}) {
  if (running) return { started: 0, sent: 0, failed: 0, finished: 0, busy: true };
  running = true;
  try {
    return await runTick({ now });
  } finally {
    running = false;
  }
}

module.exports = {
  isPermanentRecipientRejection,
  isRecipientRejection,
  tick,
  // exposed for tests / diagnostics
  materialize,
  messageIdFor,
  STALE_ERROR,
  STALE_MS,
  BREAKER_THRESHOLD,
  REJECT_THRESHOLD,
  CONCURRENCY,
};
