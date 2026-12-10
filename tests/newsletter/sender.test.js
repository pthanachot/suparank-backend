/**
 * Newsletter send worker (services/newsletter/sender.js) against a real
 * in-memory MongoDB. Only the mailer and the system-settings cache are faked
 * (require.cache, before anything is required); render.js, links.js,
 * settingsService and campaignService run for real.
 *
 * The invariants that matter for real people's inboxes:
 *   - one email per (campaign, subscriber), even with two ticks racing,
 *   - a stale claim becomes failed and is never retried,
 *   - the per-tick budget (sendRatePerMinute) is shared across campaigns,
 *   - people who left the list after materialization are skipped,
 *   - the global kill switch and the SMTP circuit breaker pause the send.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';
process.env.APP_URL = 'https://app.test';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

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
  exports: { sendEmail: (opts) => sendImpl(opts) },
};
const systemState = { emailNotificationsEnabled: true };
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
const settingsService = require(path.join(SRC, 'services/newsletter/settingsService'));
const campaignService = require(path.join(SRC, 'services/newsletter/campaignService'));
const tokens = require(path.join(SRC, 'services/newsletter/tokens'));
const senderPath = require.resolve(path.join(SRC, 'services/newsletter/sender'));
const sender = require(senderPath);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;

async function addSubscribers(n, { status = 'subscribed', tags = [], name } = {}) {
  const docs = [];
  for (let i = 0; i < n; i += 1) {
    seq += 1;
    docs.push({
      email: `person${seq}@example.com`,
      name: name === undefined ? `Person${seq} Example` : name,
      status,
      tags,
      unsubToken: tokens.randomToken(),
    });
  }
  return NewsletterSubscriber.insertMany(docs);
}

async function makeCampaign(over = {}) {
  return NewsletterCampaign.create({
    subject: 'Issue 1',
    content: 'Hello {{first_name|there}}.\n\nRead [the guide](https://suparank.ai/guide).',
    ...over,
  });
}

async function settings(patch = {}) {
  await settingsService.updateSettings({
    postalAddress: '1 Main St, Springfield',
    fromName: 'SupaRank News',
    fromEmail: 'news@suparank.ai',
    replyTo: 'hello@suparank.ai',
    sendRatePerMinute: 1000,
    ...patch,
  });
}

async function startNow(c) {
  return campaignService.sendNow(c._id, { by: 'admin@x.co', kick: false });
}

before(async () => {
  await connect();
  await Promise.all([NewsletterSend.init(), NewsletterSubscriber.init(), NewsletterCampaign.init()]);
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

describe('sender.tick: end to end', () => {
  it('materializes, sends one personalized email per subscriber, records stats and finishes', async () => {
    const subs = await addSubscribers(4);
    await addSubscribers(1, { status: 'unsubscribed' });
    await addSubscribers(1, { status: 'pending' });
    const c = await makeCampaign();
    const started = await startNow(c);
    assert.equal(started.status, 'sending');
    assert.equal(started.sentFromName, 'SupaRank News');
    assert.equal(started.sentFromEmail, 'news@suparank.ai');

    const r = await sender.tick();
    assert.deepEqual(r, { started: 0, sent: 4, failed: 0, finished: 1 });
    assert.equal(outbox.length, 4);
    assert.deepEqual(outbox.map((m) => m.to).sort(), subs.map((s) => s.email).sort());

    const rows = await NewsletterSend.find({ campaignId: c._id }).lean();
    assert.equal(rows.length, 4);
    for (const row of rows) {
      const sub = subs.find((s) => String(s._id) === String(row.subscriberId));
      const mail = outbox.find((m) => m.to === sub.email);
      const sendId = String(row._id);
      assert.equal(row.status, 'sent');
      assert.ok(row.sentAt instanceof Date);
      assert.equal(row.messageId, `<${sendId}@newsletter.suparank.ai>`);
      assert.equal(mail.messageId, row.messageId);
      assert.equal(mail.fromName, 'SupaRank News');
      assert.equal(mail.fromEmail, 'news@suparank.ai');
      assert.equal(mail.replyTo, 'hello@suparank.ai');
      assert.equal(mail.subject, 'Issue 1');
      // RFC 8058 pair, attributed to this send.
      assert.equal(mail.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
      assert.ok(mail.headers['List-Unsubscribe'].includes(`t=${sub.unsubToken}`));
      assert.ok(mail.headers['List-Unsubscribe'].includes(`s=${sendId}`));
      // Personalized per recipient.
      assert.ok(mail.html.includes(`Hello ${sub.name.split(' ')[0]}.`), 'first name in body');
      // Tracking on by default: pixel + rewritten body link, footer link untouched.
      assert.ok(mail.html.includes(`/api/public-newsletter/o/${sendId}/`), 'open pixel');
      assert.ok(mail.html.includes(`/api/public-newsletter/c/${sendId}?u=`), 'click rewrite');
      assert.ok(!mail.html.includes('href="https://suparank.ai/guide"'), 'body link rewritten');
      assert.ok(mail.html.includes(`/newsletter/unsubscribe?t=${sub.unsubToken}`), 'footer unsubscribe');
      assert.ok(mail.text.includes('1 Main St, Springfield'), 'postal address in text');
    }

    const done = await NewsletterCampaign.findById(c._id).lean();
    assert.equal(done.status, 'sent');
    assert.ok(done.completedAt);
    assert.ok(done.materializedAt);
    assert.equal(done.recipientCount, 4);

    const fresh = await NewsletterSubscriber.find({ _id: { $in: subs.map((s) => s._id) } }).lean();
    assert.ok(fresh.every((s) => s.lastSentAt instanceof Date));

    const st = await campaignService.stats(c._id);
    assert.equal(st.recipients, 4);
    assert.equal(st.sent, 4);
    assert.equal(st.queued, 0);
    assert.equal(st.openRate, 0);

    // A later tick does nothing more.
    const again = await sender.tick();
    assert.deepEqual(again, { started: 0, sent: 0, failed: 0, finished: 0 });
    assert.equal(outbox.length, 4);
  });

  it('honors trackOpens/trackClicks = false (no pixel, links unchanged)', async () => {
    await addSubscribers(1);
    const c = await makeCampaign({ trackOpens: false, trackClicks: false });
    await startNow(c);
    await sender.tick();
    assert.equal(outbox.length, 1);
    assert.ok(!outbox[0].html.includes('/api/public-newsletter/o/'));
    assert.ok(!outbox[0].html.includes('/api/public-newsletter/c/'));
    assert.ok(outbox[0].html.includes('href="https://suparank.ai/guide"'));
  });

  it('only targets subscribed people with one of the audience tags', async () => {
    const vip = await addSubscribers(2, { tags: ['vip'] });
    await addSubscribers(2, { tags: ['other'] });
    await addSubscribers(1, { status: 'unsubscribed', tags: ['vip'] });
    const c = await makeCampaign({ audience: { type: 'tags', tags: ['vip'] } });
    await startNow(c);
    await sender.tick();
    assert.deepEqual(outbox.map((m) => m.to).sort(), vip.map((s) => s.email).sort());
  });
});

describe('sender.tick: throttle', () => {
  it('sends at most sendRatePerMinute per tick and resumes on the next tick', async () => {
    await settings({ sendRatePerMinute: 4 });
    await addSubscribers(10);
    const c = await makeCampaign();
    await startNow(c);
    const t0 = Date.now();
    const minute = (n) => new Date(t0 + n * 61 * 1000);
    assert.equal((await sender.tick({ now: minute(0) })).sent, 4);
    assert.equal(outbox.length, 4);
    assert.equal((await NewsletterCampaign.findById(c._id)).status, 'sending');
    assert.equal((await sender.tick({ now: minute(1) })).sent, 4);
    const last = await sender.tick({ now: minute(2) });
    assert.equal(last.sent, 2);
    assert.equal(last.finished, 1);
    assert.equal(new Set(outbox.map((m) => m.to)).size, 10);
  });

  it('the budget is rolling: a second tick in the same minute (kick + cron) does not send the rate twice', async () => {
    await settings({ sendRatePerMinute: 4 });
    await addSubscribers(10);
    const c = await makeCampaign();
    await startNow(c);
    const t0 = Date.now();
    assert.equal((await sender.tick({ now: new Date(t0) })).sent, 4);
    // The cron fires 20 s after the send-now kick: nothing left this minute.
    assert.equal((await sender.tick({ now: new Date(t0 + 20 * 1000) })).sent, 0);
    assert.equal(outbox.length, 4);
    // Partly used window: 2 sent 30 s ago leave 2 of 4.
    await NewsletterSend.updateMany({ campaignId: c._id, status: 'sent' }, { $set: { sentAt: new Date(t0 - 120 * 1000) } });
    await NewsletterSend.updateMany(
      { _id: { $in: (await NewsletterSend.find({ campaignId: c._id, status: 'sent' }).limit(2).lean()).map((r) => r._id) } },
      { $set: { sentAt: new Date(t0 - 30 * 1000) } }
    );
    assert.equal((await sender.tick({ now: new Date(t0) })).sent, 2);
    // A minute later the full rate is back.
    assert.equal((await sender.tick({ now: new Date(t0 + 61 * 1000) })).sent, 4);
  });

  it('shares one budget across campaigns, oldest first', async () => {
    await settings({ sendRatePerMinute: 5 });
    await addSubscribers(4);
    const a = await makeCampaign({ subject: 'A' });
    const b = await makeCampaign({ subject: 'B' });
    await startNow(a);
    await sleep(5);
    await startNow(b);
    const r = await sender.tick();
    assert.equal(r.sent, 5);
    assert.equal(outbox.filter((m) => m.subject === 'A').length, 4);
    assert.equal(outbox.filter((m) => m.subject === 'B').length, 1);
    assert.equal(r.finished, 1);
  });

  it('skipped recipients do not use up the budget', async () => {
    await settings({ sendRatePerMinute: 2 });
    const subs = await addSubscribers(4);
    const c = await makeCampaign();
    await startNow(c);
    await sender.materialize(await NewsletterCampaign.findById(c._id).lean(), () => new Date());
    // The first two (claim order = _id order) left the list after materialization.
    await NewsletterSubscriber.updateMany(
      { _id: { $in: [subs[0]._id, subs[1]._id] } },
      { $set: { status: 'unsubscribed' } }
    );
    const r = await sender.tick();
    assert.equal(r.sent, 2);
    assert.deepEqual(outbox.map((m) => m.to).sort(), [subs[2].email, subs[3].email].sort());
    const skipped = await NewsletterSend.find({ campaignId: c._id, status: 'skipped' }).lean();
    assert.equal(skipped.length, 2);
    assert.match(skipped[0].error, /unsubscribed/);
  });
});

describe('sender.tick: concurrency', () => {
  it('two ticks racing (two instances, slow relay) send exactly one email per recipient', async () => {
    const subs = await addSubscribers(30);
    const c = await makeCampaign();
    await startNow(c);
    sendImpl = async (opts) => {
      await sleep(5 + Math.floor(Math.random() * 10));
      outbox.push(opts);
    };
    // A second, independent module instance = a second server process.
    delete require.cache[senderPath];
    const senderB = require(senderPath);
    require.cache[senderPath].exports = sender; // keep the original for other tests
    assert.notEqual(senderB, sender);

    // Both start before materialization, so they also race the insert.
    const [ra, rb] = await Promise.all([sender.tick(), senderB.tick()]);
    assert.equal(ra.sent + rb.sent, 30);
    assert.ok(ra.sent > 0 && rb.sent > 0, `both ticks should have sent (${ra.sent}/${rb.sent})`);
    assert.equal(outbox.length, 30);
    assert.equal(new Set(outbox.map((m) => m.to)).size, 30);
    assert.deepEqual(outbox.map((m) => m.to).sort(), subs.map((s) => s.email).sort());
    assert.equal(await NewsletterSend.countDocuments({ campaignId: c._id }), 30);
    assert.equal(await NewsletterSend.countDocuments({ campaignId: c._id, status: 'sent' }), 30);
    assert.equal((ra.finished || 0) + (rb.finished || 0), 1, 'finished exactly once');
    assert.equal((await NewsletterCampaign.findById(c._id)).status, 'sent');
  });

  it('an overlapping call in the same process returns busy without sending', async () => {
    await addSubscribers(3);
    const c = await makeCampaign();
    await startNow(c);
    sendImpl = async (opts) => {
      await sleep(20);
      outbox.push(opts);
    };
    const [a, b] = await Promise.all([sender.tick(), sender.tick()]);
    assert.equal(b.busy, true);
    assert.equal(a.sent, 3);
    assert.equal(outbox.length, 3);
  });

  it('materialization is idempotent (unique index), even when run twice at once', async () => {
    await addSubscribers(2500);
    const c = await makeCampaign();
    await startNow(c);
    const lean = await NewsletterCampaign.findById(c._id).lean();
    await Promise.all([sender.materialize(lean, () => new Date()), sender.materialize(lean, () => new Date())]);
    await sender.materialize(lean, () => new Date());
    assert.equal(await NewsletterSend.countDocuments({ campaignId: c._id }), 2500);
    assert.equal((await NewsletterCampaign.findById(c._id)).recipientCount, 2500);
  });
});

describe('sender.tick: failures', () => {
  it('a stale claim becomes failed and is never retried', async () => {
    const subs = await addSubscribers(2);
    const c = await makeCampaign();
    await startNow(c);
    await sender.materialize(await NewsletterCampaign.findById(c._id).lean(), () => new Date());
    const stale = await NewsletterSend.findOneAndUpdate(
      { campaignId: c._id, subscriberId: subs[0]._id },
      { $set: { status: 'sending', claimedAt: new Date(Date.now() - 11 * 60 * 1000) } },
      { new: true }
    );
    const r = await sender.tick();
    assert.equal(r.sent, 1);
    assert.deepEqual(outbox.map((m) => m.to), [subs[1].email]);
    const row = await NewsletterSend.findById(stale._id).lean();
    assert.equal(row.status, 'failed');
    assert.equal(row.error, sender.STALE_ERROR);
    assert.equal((await NewsletterCampaign.findById(c._id)).status, 'sent');
  });

  it('a fresh claim (another tick in flight) is left alone', async () => {
    const subs = await addSubscribers(1);
    const c = await makeCampaign();
    await startNow(c);
    await sender.materialize(await NewsletterCampaign.findById(c._id).lean(), () => new Date());
    await NewsletterSend.updateOne(
      { campaignId: c._id, subscriberId: subs[0]._id },
      { $set: { status: 'sending', claimedAt: new Date(Date.now() - 60 * 1000) } }
    );
    const r = await sender.tick();
    assert.equal(r.sent, 0);
    assert.equal(r.finished, 0);
    assert.equal((await NewsletterSend.findOne({ campaignId: c._id })).status, 'sending');
    assert.equal((await NewsletterCampaign.findById(c._id)).status, 'sending');
  });

  it('a relay error marks the row failed with a trimmed message', async () => {
    await addSubscribers(1);
    const c = await makeCampaign();
    await startNow(c);
    sendImpl = async () => {
      throw new Error(`550 rejected ${'x'.repeat(800)}`);
    };
    const r = await sender.tick();
    assert.equal(r.failed, 1);
    const row = await NewsletterSend.findOne({ campaignId: c._id }).lean();
    assert.equal(row.status, 'failed');
    assert.ok(row.error.startsWith('550 rejected'));
    assert.ok(row.error.length <= 500);
    // Every row is final: the campaign completes (failures are reported, not retried).
    assert.equal((await NewsletterCampaign.findById(c._id)).status, 'sent');
  });

  // nodemailer's shape for "every recipient was refused at RCPT TO".
  const rcptError = (to, response) =>
    Object.assign(new Error(`Can't send mail - all recipients were rejected: ${response}`), {
      code: 'EENVELOPE',
      response,
      responseCode: Number(response.slice(0, 3)),
      command: 'RCPT TO',
      rejected: [to],
    });

  it('a permanent RCPT rejection (550 5.1.1) bounces the subscriber and does not trip the breaker', async () => {
    const subs = await addSubscribers(15);
    const c = await makeCampaign();
    await startNow(c);
    const bad = new Set(subs.slice(0, 12).map((s) => s.email));
    sendImpl = async (opts) => {
      if (bad.has(opts.to)) throw rcptError(opts.to, `550 5.1.1 <${opts.to}>: Mailbox does not exist`);
      outbox.push(opts);
    };
    const r = await sender.tick();
    assert.equal(r.failed, 12);
    assert.equal(r.sent, 3);
    const cur = await NewsletterCampaign.findById(c._id).lean();
    assert.equal(cur.status, 'sent', '12 bad addresses in a row must not pause the campaign');
    const bounced = await NewsletterSubscriber.countDocuments({ status: 'bounced' });
    assert.equal(bounced, 12);
    const row = await NewsletterSend.findOne({ campaignId: c._id, email: [...bad][0] }).lean();
    assert.equal(row.bounceType, 'hard');
    assert.ok(row.bouncedAt);
  });

  it('a relay POLICY rejection at RCPT (5.7.1 relaying denied) bounces nobody and trips the breaker', async () => {
    const subs = await addSubscribers(25);
    const c = await makeCampaign();
    await startNow(c);
    sendImpl = async (opts) => {
      throw rcptError(opts.to, '550 5.7.1 Relaying denied');
    };
    const r = await sender.tick();
    assert.ok(r.failed >= 10 && r.failed <= 12, `failed ${r.failed}`);
    const cur = await NewsletterCampaign.findById(c._id).lean();
    assert.equal(cur.status, 'paused');
    assert.equal(cur.pauseReason, 'smtp_errors');
    assert.equal(await NewsletterSubscriber.countDocuments({ status: 'bounced' }), 0, 'nobody suppressed');
    assert.equal(await NewsletterSubscriber.countDocuments({ status: 'subscribed' }), subs.length);
    const failed = await NewsletterSend.find({ campaignId: c._id, status: 'failed' }).lean();
    assert.ok(failed.every((f) => f.bouncedAt === null && !f.bounceType));
  });

  it('classifies RCPT rejections: only 5.1.x / 5.2.1 or a clear "no such mailbox" text suppress', () => {
    const perm = (response, extra = {}) => sender.isPermanentRecipientRejection({ ...rcptError('a@b.co', response), ...extra });
    // Mailbox gone.
    assert.equal(perm('550 5.1.1 User unknown'), true);
    assert.equal(perm('550 5.1.10 RESOLVER.ADR.RecipientNotFound'), true);
    assert.equal(perm('550-5.1.1 The email account that you tried to reach does not exist.'), true);
    assert.equal(perm('550 5.2.1 Mailbox disabled'), true);
    // Relay / policy / sender / quota: never suppress.
    assert.equal(perm('550 5.7.1 Relaying denied'), false);
    assert.equal(perm('550 5.7.1 Sender address not verified'), false);
    assert.equal(perm('552 5.2.2 Mailbox full, quota exceeded'), false);
    assert.equal(perm('553 5.1.8 Sender address domain does not exist'), false);
    assert.equal(perm('550 5.1.7 Bad sender mailbox address syntax'), false);
    assert.equal(perm('550 4.4.1 nope'), false);
    // No enhanced code: only clear mailbox wording.
    assert.equal(perm('550 No such user here'), true);
    assert.equal(perm('550 Requested action not taken: mailbox unavailable'), true);
    assert.equal(perm('550 user unknown'), true);
    assert.equal(perm('550 Relaying denied'), false);
    assert.equal(perm('550 Daily sending quota exceeded'), false);
    assert.equal(perm('550 Sender does not exist'), false);
    assert.equal(perm('550 rejected'), false);
    // Response missing: the message text is used.
    assert.equal(sender.isPermanentRecipientRejection(Object.assign(new Error('550 5.1.1 gone'), { responseCode: 550, command: 'RCPT TO' })), true);
  });

  it('a 5xx that is not about the recipient (auth, MAIL FROM) does not bounce anyone', () => {
    const auth = Object.assign(new Error('535 auth failed'), { responseCode: 535, command: 'AUTH PLAIN' });
    const from = Object.assign(new Error('550 sender not verified'), { responseCode: 550, command: 'MAIL FROM' });
    const rcpt = Object.assign(new Error('550 no such user'), { responseCode: 550, command: 'RCPT TO' });
    const busy = Object.assign(new Error('452 mailbox full'), { responseCode: 452, command: 'RCPT TO' });
    assert.equal(sender.isPermanentRecipientRejection(auth), false);
    assert.equal(sender.isPermanentRecipientRejection(from), false);
    assert.equal(sender.isPermanentRecipientRejection(busy), false);
    assert.equal(sender.isPermanentRecipientRejection(rcpt), true);
  });

  it('20 recipient rejections in a row (even real hard bounces) pause the campaign as a safety net', async () => {
    await addSubscribers(30);
    const c = await makeCampaign();
    await startNow(c);
    sendImpl = async (opts) => {
      throw rcptError(opts.to, '550 5.1.1 User unknown');
    };
    const r = await sender.tick();
    assert.ok(r.failed >= sender.REJECT_THRESHOLD && r.failed <= sender.REJECT_THRESHOLD + 2, `failed ${r.failed}`);
    const cur = await NewsletterCampaign.findById(c._id).lean();
    assert.equal(cur.status, 'paused');
    assert.equal(cur.pauseReason, 'smtp_errors');
    assert.ok(await NewsletterSend.countDocuments({ campaignId: c._id, status: 'queued' }) > 0);
    // Resume starts a new streak.
    const resumed = await campaignService.resume(c._id, { kick: false });
    assert.equal(resumed.rejectStreak, 0);
    assert.equal(resumed.failureStreak, 0);
  });

  it('the breaker streak persists across ticks: sendRatePerMinute 3 still trips at 10', async () => {
    await settings({ sendRatePerMinute: 3 });
    await addSubscribers(20);
    const c = await makeCampaign();
    await startNow(c);
    sendImpl = async () => {
      throw new Error('421 try again later');
    };
    const t0 = Date.now();
    let failed = 0;
    for (let i = 0; i < 3; i += 1) {
      failed += (await sender.tick({ now: new Date(t0 + i * 61 * 1000) })).failed;
      assert.equal((await NewsletterCampaign.findById(c._id)).status, 'sending', `tick ${i + 1}: ${failed} failures, not yet 10`);
    }
    assert.equal(failed, 9);
    assert.equal((await NewsletterCampaign.findById(c._id)).failureStreak, 9);
    await sender.tick({ now: new Date(t0 + 3 * 61 * 1000) });
    const cur = await NewsletterCampaign.findById(c._id).lean();
    assert.equal(cur.status, 'paused');
    assert.equal(cur.pauseReason, 'smtp_errors');
    // The 4th tick's 3 workers were already in flight when the 10th failed.
    assert.equal(cur.failureStreak, 12);
    assert.equal(await NewsletterSend.countDocuments({ campaignId: c._id, status: 'failed' }), 12);
    assert.equal(await NewsletterSend.countDocuments({ campaignId: c._id, status: 'queued' }), 8);
  });

  it('a success between ticks resets the persisted streak', async () => {
    await settings({ sendRatePerMinute: 3 });
    await addSubscribers(20);
    const c = await makeCampaign();
    await startNow(c);
    let ok = false;
    sendImpl = async (opts) => {
      if (ok) {
        outbox.push(opts);
        return;
      }
      throw new Error('421 try again later');
    };
    const t0 = Date.now();
    await sender.tick({ now: new Date(t0) });
    await sender.tick({ now: new Date(t0 + 61 * 1000) });
    assert.equal((await NewsletterCampaign.findById(c._id)).failureStreak, 6);
    ok = true;
    await sender.tick({ now: new Date(t0 + 2 * 61 * 1000) });
    assert.equal((await NewsletterCampaign.findById(c._id)).failureStreak, 0);
    ok = false;
    await sender.tick({ now: new Date(t0 + 3 * 61 * 1000) });
    await sender.tick({ now: new Date(t0 + 4 * 61 * 1000) });
    const cur = await NewsletterCampaign.findById(c._id).lean();
    assert.equal(cur.status, 'sending', '6 + 6 failures split by a success never reach 10');
    assert.equal(cur.failureStreak, 6);
  });

  it('pauses every sending campaign with missing_postal_address when the footer address is cleared mid-send', async () => {
    await settings({ sendRatePerMinute: 2 });
    await addSubscribers(5);
    const c = await makeCampaign();
    await startNow(c);
    const t0 = Date.now();
    assert.equal((await sender.tick({ now: new Date(t0) })).sent, 2);
    await settings({ postalAddress: '' });
    const r = await sender.tick({ now: new Date(t0 + 61 * 1000) });
    assert.equal(r.sent, 0);
    assert.equal(outbox.length, 2);
    const cur = await NewsletterCampaign.findById(c._id).lean();
    assert.equal(cur.status, 'paused');
    assert.equal(cur.pauseReason, 'missing_postal_address');
    await assert.rejects(campaignService.resume(c._id, { kick: false }), (e) => e.code === 'missing_postal_address');
  });

  it('a successful send resets the soft-bounce streak only when the previous send did not soft-bounce', async () => {
    const [broken, fresh] = await addSubscribers(2);
    const longAgo = new Date(Date.now() - 20 * 86400000);
    const later = new Date(Date.now() - 10 * 86400000);
    // broken: last soft bounce, THEN a send that did not bounce -> reset.
    await NewsletterSubscriber.updateOne(
      { _id: broken._id },
      { $set: { softBounceCount: 2, softBounceAt: longAgo, lastSoftBounceAt: longAgo, lastSentAt: later } }
    );
    // fresh: the last send soft-bounced (bounce after the send) -> kept.
    await NewsletterSubscriber.updateOne(
      { _id: fresh._id },
      { $set: { softBounceCount: 2, softBounceAt: longAgo, lastSoftBounceAt: later, lastSentAt: longAgo } }
    );
    const c = await makeCampaign();
    await startNow(c);
    assert.equal((await sender.tick()).sent, 2);
    const b = await NewsletterSubscriber.findById(broken._id).lean();
    assert.equal(b.softBounceCount, 0);
    assert.equal(b.softBounceAt, null);
    const f = await NewsletterSubscriber.findById(fresh._id).lean();
    assert.equal(f.softBounceCount, 2);
  });

  it('10 consecutive failures pause the campaign with smtp_errors', async () => {
    await addSubscribers(20);
    const c = await makeCampaign();
    await startNow(c);
    sendImpl = async () => {
      await sleep(2);
      throw new Error('421 try again later');
    };
    const r = await sender.tick();
    assert.ok(r.failed >= 10 && r.failed <= 12, `failed ${r.failed}`);
    const cur = await NewsletterCampaign.findById(c._id).lean();
    assert.equal(cur.status, 'paused');
    assert.equal(cur.pauseReason, 'smtp_errors');
    assert.equal(await NewsletterSend.countDocuments({ campaignId: c._id, status: 'queued' }), 20 - r.failed);
    // A paused campaign is not sent by later ticks.
    sendImpl = async (opts) => outbox.push(opts);
    assert.equal((await sender.tick()).sent, 0);
    // Resume picks up where it stopped (failed rows are not retried).
    await campaignService.resume(c._id, { kick: false });
    const r2 = await sender.tick();
    assert.equal(r2.sent, 20 - r.failed);
    assert.equal((await NewsletterCampaign.findById(c._id)).status, 'sent');
  });

  it('a success resets the consecutive failure count', async () => {
    await addSubscribers(30);
    const c = await makeCampaign();
    await startNow(c);
    let n = 0;
    sendImpl = async (opts) => {
      n += 1;
      if (n % 5 === 0) {
        outbox.push(opts);
        return;
      }
      throw new Error('flaky');
    };
    const r = await sender.tick();
    assert.equal(r.sent + r.failed, 30);
    assert.equal((await NewsletterCampaign.findById(c._id)).status, 'sent');
  });

  it('pauses every sending campaign with email_disabled when the kill switch is off', async () => {
    await addSubscribers(2);
    const c = await makeCampaign();
    await startNow(c);
    systemState.emailNotificationsEnabled = false;
    const r = await sender.tick();
    assert.equal(r.sent, 0);
    assert.equal(outbox.length, 0);
    const cur = await NewsletterCampaign.findById(c._id).lean();
    assert.equal(cur.status, 'paused');
    assert.equal(cur.pauseReason, 'email_disabled');
    await assert.rejects(campaignService.resume(c._id, { kick: false }), (e) => e.code === 'email_disabled');
    systemState.emailNotificationsEnabled = true;
    const resumed = await campaignService.resume(c._id, { kick: false });
    assert.equal(resumed.status, 'sending');
    assert.equal(resumed.pauseReason, '');
    assert.equal((await sender.tick()).sent, 2);
  });

  it('a subscriber erased mid-send is skipped', async () => {
    const subs = await addSubscribers(2);
    const c = await makeCampaign();
    await startNow(c);
    await sender.materialize(await NewsletterCampaign.findById(c._id).lean(), () => new Date());
    await NewsletterSubscriber.deleteOne({ _id: subs[0]._id });
    await sender.tick();
    assert.deepEqual(outbox.map((m) => m.to), [subs[1].email]);
    const row = await NewsletterSend.findOne({ subscriberId: subs[0]._id }).lean();
    assert.equal(row.status, 'skipped');
  });
});

describe('sender.tick: pause / cancel / schedule', () => {
  it('cancel drops queued rows; later ticks send nothing', async () => {
    await settings({ sendRatePerMinute: 2 });
    await addSubscribers(5);
    const c = await makeCampaign();
    await startNow(c);
    assert.equal((await sender.tick()).sent, 2);
    const canceled = await campaignService.cancel(c._id);
    assert.equal(canceled.status, 'canceled');
    assert.equal((await sender.tick()).sent, 0);
    assert.equal(outbox.length, 2);
    const st = await campaignService.stats(c._id);
    assert.equal(st.sent, 2);
    assert.equal(st.canceled, 3);
    assert.equal(st.queued, 0);
    assert.equal((await NewsletterCampaign.findById(c._id)).status, 'canceled');
  });

  it('a manually paused campaign is not sent until resumed', async () => {
    await addSubscribers(2);
    const c = await makeCampaign();
    await startNow(c);
    await campaignService.pause(c._id);
    assert.equal((await sender.tick()).sent, 0);
    await campaignService.resume(c._id, { kick: false });
    assert.equal((await sender.tick()).sent, 2);
  });

  it('starts a due scheduled campaign and leaves a future one alone', async () => {
    await addSubscribers(2);
    const due = await makeCampaign({ subject: 'Due', status: 'scheduled', scheduledAt: new Date(Date.now() - 1000) });
    const later = await makeCampaign({
      subject: 'Later',
      status: 'scheduled',
      scheduledAt: new Date(Date.now() + 3600 * 1000),
    });
    const r = await sender.tick();
    assert.equal(r.started, 1);
    assert.equal(r.sent, 2);
    const d = await NewsletterCampaign.findById(due._id).lean();
    assert.equal(d.status, 'sent');
    assert.ok(d.startedAt);
    assert.equal(d.sentFromEmail, 'news@suparank.ai');
    assert.equal((await NewsletterCampaign.findById(later._id)).status, 'scheduled');

    // Two hours later it is due.
    const r2 = await sender.tick({ now: new Date(Date.now() + 2 * 3600 * 1000) });
    assert.equal(r2.started, 1);
    assert.equal(r2.sent, 2);
    assert.equal((await NewsletterCampaign.findById(later._id)).status, 'sent');
  });

  it('a due campaign that fails the checks goes back to draft with the reason', async () => {
    await addSubscribers(1);
    await settings({ postalAddress: '' });
    const c = await makeCampaign({ status: 'scheduled', scheduledAt: new Date(Date.now() - 1000) });
    const r = await sender.tick();
    assert.equal(r.started, 0);
    const cur = await NewsletterCampaign.findById(c._id).lean();
    assert.equal(cur.status, 'draft');
    assert.equal(cur.pauseReason, 'missing_postal_address');
    assert.equal(cur.scheduledAt, null);
    assert.equal(outbox.length, 0);

    const empty = await makeCampaign({
      status: 'scheduled',
      scheduledAt: new Date(Date.now() - 1000),
      audience: { type: 'tags', tags: ['nobody'] },
    });
    await settings();
    await sender.tick();
    assert.equal((await NewsletterCampaign.findById(empty._id)).pauseReason, 'empty_audience');

    systemState.emailNotificationsEnabled = false;
    const off = await makeCampaign({ status: 'scheduled', scheduledAt: new Date(Date.now() - 1000) });
    await sender.tick();
    const o = await NewsletterCampaign.findById(off._id).lean();
    assert.equal(o.status, 'draft');
    assert.equal(o.pauseReason, 'email_disabled');
  });

  it('a campaign whose audience emptied before materialization finishes with 0 recipients', async () => {
    const subs = await addSubscribers(1);
    const c = await makeCampaign();
    await startNow(c);
    await NewsletterSubscriber.updateOne({ _id: subs[0]._id }, { $set: { status: 'unsubscribed' } });
    const r = await sender.tick();
    assert.equal(r.sent, 0);
    assert.equal(r.finished, 1);
    const cur = await NewsletterCampaign.findById(c._id).lean();
    assert.equal(cur.status, 'sent');
    assert.equal(cur.recipientCount, 0);
  });
});
