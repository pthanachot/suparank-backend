/**
 * services/newsletter/campaignService.js against a real in-memory MongoDB:
 * validation, optimistic concurrency, the status machine, sendable checks,
 * stats/report/recipients, preview and test sends. The mailer and the
 * system-settings cache are faked through require.cache; render.js is real.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';
process.env.APP_URL = 'https://app.test';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SRC = path.join(__dirname, '..', '..', 'src');

const outbox = [];
let sendImpl = async (opts) => {
  outbox.push(opts);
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
  exports: { getSettings: () => systemState, loadSettings: async () => systemState, onSettingsChange: () => {} },
};
// sendNow()/resume() kick the worker in-process; record the kicks instead.
let kicks = 0;
const senderPath = require.resolve(path.join(SRC, 'services/newsletter/sender.js'));
require.cache[senderPath] = {
  id: senderPath,
  filename: senderPath,
  loaded: true,
  exports: {
    tick: async () => {
      kicks += 1;
      return { started: 0, sent: 0, failed: 0, finished: 0 };
    },
  },
};

const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('../helpers/memoryMongo');
const NewsletterCampaign = require(path.join(SRC, 'models/NewsletterCampaign'));
const NewsletterSend = require(path.join(SRC, 'models/NewsletterSend'));
const NewsletterSubscriber = require(path.join(SRC, 'models/NewsletterSubscriber'));
const NewsletterLinkClick = require(path.join(SRC, 'models/NewsletterLinkClick'));
const settingsService = require(path.join(SRC, 'services/newsletter/settingsService'));
const svc = require(path.join(SRC, 'services/newsletter/campaignService'));
const tokens = require(path.join(SRC, 'services/newsletter/tokens'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOUR = 3600 * 1000;
let seq = 0;

async function addSubscribers(n, { status = 'subscribed', tags = [] } = {}) {
  const docs = [];
  for (let i = 0; i < n; i += 1) {
    seq += 1;
    docs.push({ email: `p${seq}@example.com`, name: `Pat${seq} Lee`, status, tags, unsubToken: tokens.randomToken() });
  }
  return NewsletterSubscriber.insertMany(docs);
}

const draft = (over = {}) => svc.create({ subject: 'Hello', content: 'Body text.', ...over }, { by: 'admin@x.co' });

async function rejectsWith(promise, status, code) {
  await assert.rejects(promise, (e) => {
    assert.equal(e.status, status, `status ${e.status} (${e.message})`);
    if (code) assert.equal(e.code, code);
    assert.ok(!/—/.test(e.message), 'no em dash in messages');
    return true;
  });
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
  kicks = 0;
  sendImpl = async (opts) => {
    outbox.push(opts);
  };
  systemState.emailNotificationsEnabled = true;
  await settingsService.updateSettings({ postalAddress: '1 Main St', fromName: 'SupaRank News' });
});

describe('create / update / validation', () => {
  it('creates a draft with tracking defaults from settings', async () => {
    await settingsService.updateSettings({ defaultTrackOpens: false, defaultTrackClicks: true });
    const c = await svc.create({ name: 'N', subject: 'S', audience: { type: 'tags', tags: ['VIP News', 'vip-news', ''] } }, { by: 'a@x.co' });
    assert.equal(c.status, 'draft');
    assert.equal(c.trackOpens, false);
    assert.equal(c.trackClicks, true);
    assert.deepEqual(c.audience.tags, ['vip-news']);
    assert.equal(c.createdBy, 'a@x.co');
    assert.equal(c.version, 1);
    const ser = svc.serialize(c);
    assert.equal(typeof ser.id, 'string');
    assert.equal(ser.scheduledAt, null);
    assert.equal(typeof ser.createdAt, 'string');
  });

  it('rejects bad input with readable 400s', async () => {
    await rejectsWith(svc.create({ subject: 'x'.repeat(201) }), 400, 'invalid_input');
    await rejectsWith(svc.create({ subject: 'two\nlines' }), 400, 'invalid_input');
    await rejectsWith(svc.create({ preheader: 'a\rb' }), 400, 'invalid_input');
    await rejectsWith(svc.create({ content: 42 }), 400, 'invalid_input');
    await rejectsWith(svc.create({ audience: { type: 'segment' } }), 400, 'invalid_input');
    await rejectsWith(svc.create({ trackOpens: 'yes' }), 400, 'invalid_input');
  });

  it('update bumps version, enforces it, and refuses non-editable campaigns', async () => {
    const c = await draft();
    const { campaign: u1, changed } = await svc.update(c._id, { version: 1, subject: 'New ' }, { by: 'b@x.co' });
    assert.equal(u1.version, 2);
    assert.equal(u1.subject, 'New ', 'stored as typed (autosave mid-word)');
    assert.equal(u1.updatedBy, 'b@x.co');
    assert.deepEqual(changed, ['subject']);

    await assert.rejects(svc.update(c._id, { version: 1, subject: 'stale' }), (e) => {
      assert.equal(e.status, 409);
      assert.equal(e.code, 'version_conflict');
      assert.equal(e.extra.version, 2);
      return true;
    });

    await NewsletterCampaign.updateOne({ _id: c._id }, { $set: { status: 'sending' } });
    await rejectsWith(svc.update(c._id, { version: 2, subject: 'late' }), 409, 'not_editable');
    await rejectsWith(svc.update(new mongoose.Types.ObjectId(), { subject: 'x' }), 404, 'not_found');
  });

  it('a scheduled campaign stays editable', async () => {
    await addSubscribers(1);
    const c = await draft();
    await svc.schedule(c._id, new Date(Date.now() + HOUR));
    const { campaign } = await svc.update(c._id, { version: 1, content: 'Changed.' });
    assert.equal(campaign.status, 'scheduled');
    assert.equal(campaign.content, 'Changed.');
  });
});

describe('remove / duplicate', () => {
  it('deletes drafts and canceled campaigns (with their rows) only', async () => {
    const d = await draft();
    assert.deepEqual(await svc.remove(d._id), { success: true });
    assert.equal(await NewsletterCampaign.countDocuments({ _id: d._id }), 0);

    const sent = await draft();
    await NewsletterCampaign.updateOne({ _id: sent._id }, { $set: { status: 'sent' } });
    await rejectsWith(svc.remove(sent._id), 409, 'not_deletable');

    const canceled = await draft();
    await NewsletterCampaign.updateOne({ _id: canceled._id }, { $set: { status: 'canceled' } });
    const sub = (await addSubscribers(1))[0];
    const row = await NewsletterSend.create({ campaignId: canceled._id, subscriberId: sub._id, email: sub.email });
    await NewsletterLinkClick.create({ campaignId: canceled._id, sendId: row._id, url: 'https://a.co' });
    await svc.remove(canceled._id);
    assert.equal(await NewsletterSend.countDocuments({ campaignId: canceled._id }), 0);
    assert.equal(await NewsletterLinkClick.countDocuments({ campaignId: canceled._id }), 0);
    await rejectsWith(svc.remove(new mongoose.Types.ObjectId()), 404, 'not_found');
  });

  it('duplicate makes a fresh draft named "Copy of ..."', async () => {
    const c = await draft({ name: 'March issue', audience: { type: 'tags', tags: ['a'] }, trackClicks: false });
    await NewsletterCampaign.updateOne({ _id: c._id }, { $set: { status: 'sent', recipientCount: 9 } });
    const d = await svc.duplicate(c._id, { by: 'z@x.co' });
    assert.equal(d.status, 'draft');
    assert.equal(d.name, 'Copy of March issue');
    assert.equal(d.subject, 'Hello');
    assert.deepEqual(d.audience.tags, ['a']);
    assert.equal(d.trackClicks, false);
    assert.equal(d.recipientCount, 0);
    assert.equal(d.version, 1);
    assert.equal(d.createdBy, 'z@x.co');
  });
});

describe('audience', () => {
  it('counts subscribed people only, optionally by any tag', async () => {
    await addSubscribers(2, { tags: ['a'] });
    await addSubscribers(1, { tags: ['b'] });
    await addSubscribers(1, { tags: ['a'], status: 'pending' });
    await addSubscribers(1, { tags: ['a'], status: 'bounced' });
    assert.equal(await svc.audienceCount({ type: 'all' }), 3);
    assert.equal(await svc.audienceCount({ type: 'tags', tags: ['a'] }), 2);
    assert.equal(await svc.audienceCount({ type: 'tags', tags: ['a', 'b'] }), 3);
    assert.equal(await svc.audienceCount({ type: 'tags', tags: [] }), 0);
    assert.deepEqual(svc.audienceQuery(undefined), { status: 'subscribed' });
  });
});

describe('sendable checks + transitions', () => {
  it('sendNow refuses with each sendable code', async () => {
    await rejectsWith(svc.sendNow((await draft({ subject: '  ' }))._id), 400, 'missing_subject');
    await rejectsWith(svc.sendNow((await draft({ content: ' \n ' }))._id), 400, 'empty_content');
    const ok = await draft();
    await rejectsWith(svc.sendNow(ok._id), 400, 'empty_audience');
    await addSubscribers(1);
    systemState.emailNotificationsEnabled = false;
    await rejectsWith(svc.sendNow(ok._id), 400, 'email_disabled');
    systemState.emailNotificationsEnabled = true;
    await settingsService.updateSettings({ postalAddress: '' });
    await rejectsWith(svc.sendNow(ok._id), 400, 'missing_postal_address');
    assert.equal(kicks, 0);
    assert.equal((await NewsletterCampaign.findById(ok._id)).status, 'draft');
  });

  it('sendNow claims draft -> sending once, snapshots the sender and kicks the worker', async () => {
    await addSubscribers(1);
    await settingsService.updateSettings({ fromEmail: 'news@suparank.ai' });
    const c = await draft();
    await NewsletterCampaign.updateOne({ _id: c._id }, { $set: { pauseReason: 'empty_audience' } });
    const s = await svc.sendNow(c._id, { by: 'a@x.co' });
    assert.equal(s.status, 'sending');
    assert.ok(s.startedAt);
    assert.equal(s.pauseReason, '');
    assert.equal(s.sentFromName, 'SupaRank News');
    assert.equal(s.sentFromEmail, 'news@suparank.ai');
    await sleep(5);
    assert.equal(kicks, 1);
    await rejectsWith(svc.sendNow(c._id), 409, 'not_editable');
  });

  it('two concurrent sendNow calls: exactly one wins', async () => {
    await addSubscribers(1);
    const c = await draft();
    const results = await Promise.allSettled([svc.sendNow(c._id, { kick: false }), svc.sendNow(c._id, { kick: false })]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const lost = results.find((r) => r.status === 'rejected');
    assert.equal(lost.reason.status, 409);
  });

  it('schedule validates the time window and the sendable checks', async () => {
    const c = await draft();
    await rejectsWith(svc.schedule(c._id, 'not a date'), 400, 'invalid_date');
    await rejectsWith(svc.schedule(c._id, undefined), 400, 'invalid_date');
    await rejectsWith(svc.schedule(c._id, new Date(Date.now() + 30 * 1000).toISOString()), 400, 'invalid_date');
    await rejectsWith(svc.schedule(c._id, new Date(Date.now() + 400 * 24 * HOUR).toISOString()), 400, 'invalid_date');
    await rejectsWith(svc.schedule(c._id, new Date(Date.now() + HOUR).toISOString()), 400, 'empty_audience');
    await addSubscribers(1);
    const when = new Date(Date.now() + HOUR);
    const s = await svc.schedule(c._id, when.toISOString(), { by: 'a@x.co' });
    assert.equal(s.status, 'scheduled');
    assert.equal(s.scheduledAt.getTime(), when.getTime());
    // Reschedule while scheduled is allowed.
    const s2 = await svc.schedule(c._id, new Date(Date.now() + 2 * HOUR).toISOString());
    assert.equal(s2.status, 'scheduled');
    const u = await svc.unschedule(c._id);
    assert.equal(u.status, 'draft');
    assert.equal(u.scheduledAt, null);
    await rejectsWith(svc.unschedule(c._id), 409, 'not_editable');
  });

  it('pause / resume / cancel follow the status machine', async () => {
    await addSubscribers(2);
    const c = await draft();
    await rejectsWith(svc.pause(c._id), 409, 'not_editable');
    await rejectsWith(svc.resume(c._id), 409, 'not_editable');
    await rejectsWith(svc.cancel(c._id), 409, 'not_editable');
    await svc.sendNow(c._id, { kick: false });
    const p = await svc.pause(c._id);
    assert.equal(p.status, 'paused');
    assert.ok(p.pausedAt);
    const r = await svc.resume(c._id, { kick: false });
    assert.equal(r.status, 'sending');
    assert.equal(r.pausedAt, null);
    // Rows exist: cancel drops the queued ones and keeps the rest.
    const subs = await NewsletterSubscriber.find().lean();
    await NewsletterSend.insertMany([
      { campaignId: c._id, subscriberId: subs[0]._id, email: subs[0].email, status: 'sent' },
      { campaignId: c._id, subscriberId: subs[1]._id, email: subs[1].email },
    ]);
    const x = await svc.cancel(c._id);
    assert.equal(x.status, 'canceled');
    assert.ok(x.canceledAt);
    const st = await svc.stats(c._id);
    assert.equal(st.sent, 1);
    assert.equal(st.canceled, 1);
    await rejectsWith(svc.cancel(c._id), 409, 'not_editable');
  });

  it('a scheduled campaign can be canceled', async () => {
    await addSubscribers(1);
    const c = await draft();
    await svc.schedule(c._id, new Date(Date.now() + HOUR));
    assert.equal((await svc.cancel(c._id)).status, 'canceled');
  });
});

describe('stats / list / report / recipients', () => {
  async function seedSentCampaign() {
    const subs = await addSubscribers(4);
    const c = await draft({ name: 'Report me' });
    const startedAt = new Date(Date.now() - 5 * HOUR);
    startedAt.setUTCMinutes(10, 0, 0);
    await NewsletterCampaign.updateOne({ _id: c._id }, { $set: { status: 'sent', startedAt, recipientCount: 4 } });
    const t = (h) => new Date(startedAt.getTime() + h * HOUR);
    const rows = await NewsletterSend.insertMany([
      { campaignId: c._id, subscriberId: subs[0]._id, email: subs[0].email, status: 'sent', sentAt: t(0), openedAt: t(0.5), openCount: 3, clickedAt: t(1.2), clickCount: 2 },
      { campaignId: c._id, subscriberId: subs[1]._id, email: subs[1].email, status: 'sent', sentAt: t(0), openedAt: t(1.5), openCount: 1, unsubscribedAt: t(2) },
      { campaignId: c._id, subscriberId: subs[2]._id, email: subs[2].email, status: 'sent', sentAt: t(0), bouncedAt: t(0.1), bounceType: 'hard' },
      { campaignId: c._id, subscriberId: subs[3]._id, email: subs[3].email, status: 'failed', error: 'nope' },
    ]);
    await NewsletterLinkClick.insertMany([
      { campaignId: c._id, sendId: rows[0]._id, url: 'https://a.co/x' },
      { campaignId: c._id, sendId: rows[0]._id, url: 'https://a.co/x' },
      { campaignId: c._id, sendId: rows[1]._id, url: 'https://a.co/x' },
      { campaignId: c._id, sendId: rows[0]._id, url: 'https://b.co' },
    ]);
    return { c, subs, rows, startedAt };
  }

  it('stats: counts by status and rates over sent (null when nothing sent)', async () => {
    const { c } = await seedSentCampaign();
    const st = await svc.stats(c._id);
    assert.equal(st.recipients, 4);
    assert.equal(st.sent, 3);
    assert.equal(st.failed, 1);
    assert.equal(st.opened, 2);
    assert.equal(st.clicked, 1);
    assert.equal(st.unsubscribed, 1);
    assert.equal(st.bounced, 1);
    assert.equal(st.complained, 0);
    assert.equal(st.openRate, 2 / 3);
    assert.equal(st.clickRate, 1 / 3);
    assert.equal(st.unsubscribeRate, 1 / 3);
    assert.equal(st.bounceRate, 1 / 3);
    const empty = await svc.stats((await draft())._id);
    assert.equal(empty.sent, 0);
    assert.equal(empty.openRate, null);
    assert.equal(empty.clickRate, null);
  });

  it('bounceRate: RCPT hard bounces (failed + bouncedAt) count in both numerator and base', async () => {
    const { c, subs, rows } = await seedSentCampaign();
    // The failed row was a hard bounce at RCPT.
    await NewsletterSend.updateOne({ _id: rows[3]._id }, { $set: { bouncedAt: new Date(), bounceType: 'hard' } });
    const st = await svc.stats(c._id);
    assert.equal(st.bounced, 2);
    assert.equal(st.bounceRate, 2 / 4, '(1 webhook bounce + 1 RCPT bounce) / (3 sent + 1 failed-bounced)');
    assert.equal(st.openRate, 2 / 3, 'other rates stay over sent');
    assert.ok(!('bounceBase' in st), 'internal counter not exposed');
    // Only RCPT bounces, nothing sent: a rate, not null and not > 1.
    const only = await draft();
    await NewsletterSend.create({ campaignId: only._id, subscriberId: subs[0]._id, email: subs[0].email, status: 'failed', bouncedAt: new Date() });
    const st2 = await svc.stats(only._id);
    assert.equal(st2.bounceRate, 1);
    assert.equal(st2.openRate, null);
    // A plain relay failure (no bouncedAt) and nothing sent: null.
    const none = await draft();
    await NewsletterSend.create({ campaignId: none._id, subscriberId: subs[1]._id, email: subs[1].email, status: 'failed', error: 'x' });
    assert.equal((await svc.stats(none._id)).bounceRate, null);
    assert.equal(svc.emptyStats().bounceRate, null);
    assert.ok(!('bounceBase' in svc.emptyStats()));
  });

  it('list: summaries without content, with live stats, filter and pagination', async () => {
    const { c } = await seedSentCampaign();
    await draft({ subject: 'D1' });
    await draft({ subject: 'D2' });
    const all = await svc.list({ limit: 2 });
    assert.equal(all.campaigns.length, 2);
    assert.deepEqual(all.pagination, { page: 1, limit: 2, total: 3, pages: 2 });
    assert.ok(all.campaigns.every((x) => !('content' in x) && x.stats));
    const sentOnly = await svc.list({ status: 'sent' });
    assert.equal(sentOnly.campaigns.length, 1);
    assert.equal(sentOnly.campaigns[0].id, String(c._id));
    assert.equal(sentOnly.campaigns[0].stats.sent, 3);
    const drafts = await svc.list({ status: 'draft,scheduled' });
    assert.equal(drafts.campaigns.length, 2);
    assert.equal(drafts.campaigns[0].stats.recipients, 0);
    await rejectsWith(svc.list({ status: 'bogus' }), 400, 'invalid_input');
  });

  it('report: top links (total + unique by send) and an hourly timeline from startedAt', async () => {
    const { c, startedAt } = await seedSentCampaign();
    const r = await svc.report(c._id);
    assert.deepEqual(r.links, [
      { url: 'https://a.co/x', clicks: 3, uniqueClicks: 2 },
      { url: 'https://b.co', clicks: 1, uniqueClicks: 1 },
    ]);
    const start = new Date(startedAt);
    start.setUTCMinutes(0, 0, 0);
    assert.equal(r.timeline[0].hour, start.toISOString());
    assert.ok(r.timeline.length >= 5 && r.timeline.length <= 7, `len ${r.timeline.length}`);
    // startedAt is hh:10; opens at +0.5 h (hh:40 -> bucket 0) and +1.5 h (bucket 1); click at +1.2 h (bucket 1).
    assert.equal(r.timeline[0].opens, 1);
    assert.equal(r.timeline[1].opens, 1);
    assert.equal(r.timeline[1].clicks, 1);
    assert.equal(r.timeline.reduce((n, b) => n + b.opens, 0), 2);
    assert.equal(r.stats.sent, 3);

    const notStarted = await svc.report((await draft())._id);
    assert.deepEqual(notStarted.timeline, []);
    assert.deepEqual(notStarted.links, []);
  });

  it('report timeline is capped at 72 hours', async () => {
    const c = await draft();
    await NewsletterCampaign.updateOne({ _id: c._id }, { $set: { status: 'sent', startedAt: new Date(Date.now() - 10 * 24 * HOUR) } });
    const r = await svc.report(c._id);
    assert.equal(r.timeline.length, 72);
  });

  it('recipients: filters, search, pagination and shape', async () => {
    const { c, subs } = await seedSentCampaign();
    const all = await svc.recipients(c._id, {});
    assert.equal(all.pagination.total, 4);
    const row = all.recipients.find((x) => x.email === subs[0].email);
    assert.deepEqual(Object.keys(row).sort(), [
      'bouncedAt', 'clickCount', 'clickedAt', 'complainedAt', 'email', 'error', 'id', 'openCount', 'openedAt', 'sentAt', 'status', 'unsubscribedAt',
    ]);
    assert.equal(row.openCount, 3);
    assert.equal((await svc.recipients(c._id, { filter: 'opened' })).pagination.total, 2);
    assert.equal((await svc.recipients(c._id, { filter: 'clicked' })).pagination.total, 1);
    assert.equal((await svc.recipients(c._id, { filter: 'bounced' })).pagination.total, 1);
    assert.equal((await svc.recipients(c._id, { filter: 'unsubscribed' })).pagination.total, 1);
    assert.equal((await svc.recipients(c._id, { filter: 'failed' })).recipients[0].error, 'nope');
    assert.equal((await svc.recipients(c._id, { status: 'sent' })).pagination.total, 3);
    const found = await svc.recipients(c._id, { q: subs[1].email.toUpperCase() });
    assert.deepEqual(found.recipients.map((x) => x.email), [subs[1].email]);
    assert.equal((await svc.recipients(c._id, { q: '.*' })).pagination.total, 0, 'regex is escaped');
    const page2 = await svc.recipients(c._id, { limit: 3, page: 2 });
    assert.equal(page2.recipients.length, 1);
    assert.equal(page2.pagination.pages, 2);
    await rejectsWith(svc.recipients(c._id, { filter: 'weird' }), 400, 'invalid_input');
  });

  it('overviewCampaigns: recent 5, averages over the last sent, current sending', async () => {
    const { c } = await seedSentCampaign();
    await NewsletterCampaign.updateOne({ _id: c._id }, { $set: { completedAt: new Date() } });
    const live = await draft({ subject: 'Live' });
    await NewsletterCampaign.updateOne({ _id: live._id }, { $set: { status: 'sending', startedAt: new Date() } });
    const o = await svc.overviewCampaigns();
    assert.equal(o.recentCampaigns.length, 2);
    assert.equal(o.averages.campaigns, 1);
    assert.equal(o.averages.openRate, 2 / 3);
    assert.equal(o.sending.id, String(live._id));
    assert.ok(o.sending.stats);
    await clear();
    const none = await svc.overviewCampaigns();
    assert.deepEqual(none.averages, { openRate: null, clickRate: null, campaigns: 0 });
    assert.equal(none.sending, null);
  });

  it('overviewCampaigns: a rate is averaged only over campaigns that tracked it', async () => {
    const { c } = await seedSentCampaign();
    await NewsletterCampaign.updateOne({ _id: c._id }, { $set: { completedAt: new Date(), trackOpens: false } });
    const o = await svc.overviewCampaigns();
    assert.equal(o.averages.campaigns, 1);
    assert.equal(o.averages.openRate, null, 'opens were not tracked: no average, not 0%');
    assert.notEqual(o.averages.clickRate, null, 'clicks were tracked');
  });
});

describe('preview / test send', () => {
  it('preview renders with the sample subscriber, no tracking, and returns warnings', async () => {
    const p = await svc.preview({ subject: 'Hi {{first_name}}', content: 'Hey {{name}}. [x](http://plain.example)' });
    assert.equal(p.subject, 'Hi Alex');
    assert.ok(p.html.includes('Alex Rivera'));
    assert.ok(!p.html.includes('/api/public-newsletter/o/'));
    assert.ok(p.warnings.includes('http_links'));
    assert.ok(typeof p.text === 'string' && p.text.length > 0);
    const empty = await svc.preview({});
    assert.ok(empty.warnings.includes('missing_subject'));
    assert.ok(empty.warnings.includes('empty_content'));
  });

  it('test send: "[Test]" subject, real subscriber data when on the list, no tracking', async () => {
    const [sub] = await addSubscribers(1);
    const c = await draft({ subject: 'Hi {{first_name|friend}}', content: 'Go [here](https://suparank.ai/x).' });
    const r = await svc.testSend(String(c._id), [sub.email.toUpperCase(), ' new@person.co ', sub.email]);
    assert.deepEqual(r, { sent: [sub.email, 'new@person.co'], failed: [] });
    assert.equal(outbox.length, 2);
    const mine = outbox.find((m) => m.to === sub.email);
    const other = outbox.find((m) => m.to === 'new@person.co');
    assert.equal(mine.subject, `[Test] Hi ${sub.name.split(' ')[0]}`);
    assert.equal(other.subject, '[Test] Hi Alex');
    for (const m of outbox) {
      assert.ok(!m.html.includes('/api/public-newsletter/o/'), 'no pixel');
      assert.ok(m.html.includes('href="https://suparank.ai/x"'), 'links unchanged');
      assert.equal(m.fromName, 'SupaRank News');
      assert.equal(m.messageId, undefined);
    }
    assert.ok(mine.html.includes(`/newsletter/unsubscribe?t=${sub.unsubToken}`));
    assert.ok(mine.headers['List-Unsubscribe']);
    assert.ok(other.html.includes('href="https://app.test/newsletter"'), 'non-subscriber gets the landing page');
    assert.equal(other.headers, undefined);
    assert.equal(await NewsletterSend.countDocuments({}), 0, 'tests leave no stats rows');
  });

  it('test send: unsaved editor fields override the stored campaign', async () => {
    const c = await draft({ subject: 'Old', content: 'Old body.' });
    await svc.testSend(c._id, ['me@x.co'], { overrides: { subject: 'New', content: 'New body.', emails: ['ignored'] } });
    assert.equal(outbox[0].subject, '[Test] New');
    assert.ok(outbox[0].html.includes('New body.'));
  });

  it('test send: validates addresses and content; reports relay failures per address', async () => {
    const c = await draft();
    await rejectsWith(svc.testSend(c._id, []), 400, 'invalid_emails');
    await rejectsWith(svc.testSend(c._id, ['a@x.co', 'b@x.co', 'c@x.co', 'd@x.co', 'e@x.co', 'f@x.co']), 400, 'invalid_emails');
    await rejectsWith(svc.testSend(c._id, ['not-an-email']), 400, 'invalid_emails');
    await rejectsWith(svc.testSend((await draft({ subject: '' }))._id, ['a@x.co']), 400, 'missing_subject');
    systemState.emailNotificationsEnabled = false;
    await rejectsWith(svc.testSend(c._id, ['a@x.co']), 400, 'email_disabled');
    systemState.emailNotificationsEnabled = true;
    sendImpl = async (opts) => {
      if (opts.to === 'bad@x.co') throw new Error('550 mailbox unavailable');
      outbox.push(opts);
    };
    const r = await svc.testSend(c._id, 'good@x.co, bad@x.co');
    assert.deepEqual(r.sent, ['good@x.co']);
    assert.deepEqual(r.failed, [{ email: 'bad@x.co', error: '550 mailbox unavailable' }]);
  });
});
