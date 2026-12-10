/**
 * subscriberService + tracking against a real (in-memory) MongoDB.
 * The mailer and the system settings are faked through require.cache BEFORE
 * the service is required. No SMTP, no network.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

process.env.NEWSLETTER_SECRET = process.env.NEWSLETTER_SECRET || 'test-newsletter-secret';
process.env.APP_URL = 'https://app.test';

const SRC = path.join(__dirname, '../../src');

// ── fakes ──
const sent = [];
let failSend = false;
const systemSettings = { emailNotificationsEnabled: true };
const fake = (rel, exports) => {
  const p = require.resolve(path.join(SRC, rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
fake('utils/emailService.js', {
  sendEmail: async (opts) => {
    if (failSend) throw new Error('SMTP down');
    sent.push(opts);
    return { messageId: 'x' };
  },
});
fake('services/systemSettingsService.js', { getSettings: () => systemSettings });

const db = require('../helpers/memoryMongo');
const svc = require(path.join(SRC, 'services/newsletter/subscriberService.js'));
const tracking = require(path.join(SRC, 'services/newsletter/tracking.js'));
const settingsService = require(path.join(SRC, 'services/newsletter/settingsService.js'));
const Sub = require(path.join(SRC, 'models/NewsletterSubscriber.js'));
const Send = require(path.join(SRC, 'models/NewsletterSend.js'));
const Click = require(path.join(SRC, 'models/NewsletterLinkClick.js'));
const Campaign = require(path.join(SRC, 'models/NewsletterCampaign.js'));
const NewsletterSettings = require(path.join(SRC, 'models/NewsletterSettings.js'));
const { randomToken } = require(path.join(SRC, 'services/newsletter/tokens.js'));

async function setSettings(patch) {
  await settingsService.getSettings({ fresh: true });
  await NewsletterSettings.updateOne({ key: 'global' }, { $set: patch });
  settingsService._resetCache();
}

async function signup(email, extra = {}) {
  const r = await svc.subscribe({ email, name: 'Pat', ip: '1.2.3.4', userAgent: 'UA', consentText: 'Subscribed via footer', ...extra });
  await svc._flushBackground();
  return r;
}

const tokenFromConfirmEmail = (mail) => /confirm\?t=([a-f0-9]{64})/.exec(mail.html)[1];

before(async () => {
  await db.connect();
  await Promise.all([Sub.init(), Send.init()]);
});
after(async () => {
  await db.disconnect();
});
beforeEach(async () => {
  await db.clear();
  settingsService._resetCache();
  sent.length = 0;
  failSend = false;
  systemSettings.emailNotificationsEnabled = true;
});

describe('normalizeEmail / isValidEmail / maskEmail', () => {
  it('normalizes and validates', () => {
    assert.equal(svc.normalizeEmail('  Foo@Bar.COM '), 'foo@bar.com');
    assert.ok(svc.isValidEmail('a@b.co'));
    for (const bad of ['', 'a', 'a@b', 'a b@c.co', 'a,b@c.co', 'a@b.co,c@d.co', '<a@b.co>', 'a@b.co\r\nBcc: x@y.z', `${'a'.repeat(250)}@b.co`, null, 5]) {
      assert.ok(!svc.isValidEmail(bad), `should reject ${bad}`);
    }
  });
  it('masks', () => {
    assert.equal(svc.maskEmail('alex@gmail.com'), 'a***@g***.com');
    assert.equal(svc.maskEmail('x@mail.co.uk'), 'x***@m***.uk');
  });
});

describe('subscribe (double opt-in on, the default)', () => {
  it('new address -> pending + confirmation email + signup tags', async () => {
    await setSettings({ signupTags: ['site'], fromName: 'SR News' });
    const r = await signup('New@Example.com');
    assert.deepEqual(r, { ok: true, doubleOptIn: true });
    const s = await Sub.findOne({ email: 'new@example.com' }).lean();
    assert.equal(s.status, 'pending');
    assert.deepEqual(s.tags, ['site']);
    assert.match(s.confirmToken, /^[a-f0-9]{64}$/);
    assert.equal(s.consent.ip, '1.2.3.4');
    assert.equal(s.consent.text, 'Subscribed via footer');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'new@example.com');
    assert.equal(sent[0].subject, 'Confirm your subscription to The SupaRank Newsletter');
    assert.equal(sent[0].fromName, 'SR News');
    assert.equal(tokenFromConfirmEmail(sent[0]), s.confirmToken);
    assert.match(sent[0].html, /If you did not sign up, ignore this email\./);
    assert.doesNotMatch(sent[0].html + sent[0].subject, /—/, 'no em dashes');
  });

  it('every state answers the same generic result', async () => {
    const results = [];
    results.push(await signup('a@x.co'));
    results.push(await signup('a@x.co')); // pending
    await Sub.updateOne({ email: 'a@x.co' }, { status: 'subscribed' });
    results.push(await signup('a@x.co'));
    await Sub.updateOne({ email: 'a@x.co' }, { status: 'bounced' });
    results.push(await signup('a@x.co'));
    for (const r of results) assert.deepEqual(r, { ok: true, doubleOptIn: true });
  });

  it('pending: resends at most once per 10 minutes, same token', async () => {
    await signup('p@x.co');
    await signup('p@x.co');
    assert.equal(sent.length, 1, 'second signup within cooldown sends nothing');
    await Sub.updateOne({ email: 'p@x.co' }, { confirmSentAt: new Date(Date.now() - 11 * 60 * 1000) });
    await signup('p@x.co');
    assert.equal(sent.length, 2);
    assert.equal(tokenFromConfirmEmail(sent[0]), tokenFromConfirmEmail(sent[1]));
  });

  it('subscribed: no-op, no email, name not overwritten', async () => {
    await Sub.create({ email: 's@x.co', name: 'Real', status: 'subscribed', unsubToken: randomToken() });
    await signup('s@x.co', { name: 'Attacker' });
    assert.equal(sent.length, 0);
    assert.equal((await Sub.findOne({ email: 's@x.co' })).name, 'Real');
  });

  it('bounced / complained: silent no-op', async () => {
    await Sub.create({ email: 'b@x.co', status: 'bounced', unsubToken: randomToken() });
    await Sub.create({ email: 'c@x.co', status: 'complained', unsubToken: randomToken() });
    await signup('b@x.co');
    await signup('c@x.co');
    assert.equal(sent.length, 0);
    assert.equal((await Sub.findOne({ email: 'b@x.co' })).status, 'bounced');
    assert.equal((await Sub.findOne({ email: 'c@x.co' })).status, 'complained');
  });

  it('unsubscribed -> pending + confirmation, even with double opt-in OFF', async () => {
    await setSettings({ doubleOptIn: false });
    await Sub.create({ email: 'u@x.co', status: 'unsubscribed', unsubToken: randomToken(), unsubscribedAt: new Date() });
    const r = await signup('u@x.co');
    assert.equal(r.doubleOptIn, false);
    const s = await Sub.findOne({ email: 'u@x.co' });
    assert.equal(s.status, 'pending');
    assert.equal(sent.length, 1);
    assert.match(sent[0].subject, /^Confirm your subscription/);
  });

  it('send failure does not throw and releases the cooldown', async () => {
    failSend = true;
    const r = await signup('f@x.co');
    assert.deepEqual(r, { ok: true, doubleOptIn: true });
    failSend = false;
    await signup('f@x.co');
    assert.equal(sent.length, 1, 'retry right away works');
  });

  it('email kill switch: the row is stored, no email goes out', async () => {
    systemSettings.emailNotificationsEnabled = false;
    await signup('k@x.co');
    assert.equal(sent.length, 0);
    assert.equal((await Sub.findOne({ email: 'k@x.co' })).status, 'pending');
  });

  it('concurrent signups for one address create one row and one email', async () => {
    await Promise.all([1, 2, 3, 4, 5].map(() => svc.subscribe({ email: 'race@x.co' })));
    await svc._flushBackground();
    assert.equal(await Sub.countDocuments({ email: 'race@x.co' }), 1);
    assert.equal(sent.length, 1);
  });

  it('invalid email -> 400 error', async () => {
    await assert.rejects(svc.subscribe({ email: 'nope' }), (e) => e.status === 400);
  });
});

describe('subscribe (double opt-in off)', () => {
  it('new address -> subscribed, welcome email when enabled', async () => {
    await setSettings({ doubleOptIn: false, 'welcome.enabled': true, postalAddress: '1 Main St' });
    await signup('w@x.co', { name: 'Wendy Smith' });
    const s = await Sub.findOne({ email: 'w@x.co' });
    assert.equal(s.status, 'subscribed');
    assert.ok(s.subscribedAt);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].subject, 'Welcome to the SupaRank newsletter');
    // Default welcome greets by {{first_name|there}} (models/NewsletterSettings.js).
    assert.match(sent[0].html, /Hi Wendy,/);
    assert.ok(sent[0].headers['List-Unsubscribe'].includes(s.unsubToken));
    assert.equal(sent[0].headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.match(sent[0].text, /1 Main St/);
  });

  it('no welcome email when disabled', async () => {
    await setSettings({ doubleOptIn: false });
    await signup('nw@x.co');
    assert.equal(sent.length, 0);
  });
});

describe('confirm', () => {
  it('confirmed, then already on a second click; welcome once', async () => {
    await setSettings({ 'welcome.enabled': true });
    await signup('c1@x.co');
    const token = tokenFromConfirmEmail(sent[0]);
    const r1 = await svc.confirm(token);
    await svc._flushBackground();
    assert.equal(r1.status, 'confirmed');
    const s = await Sub.findOne({ email: 'c1@x.co' });
    assert.equal(s.status, 'subscribed');
    assert.ok(s.confirmedAt && s.subscribedAt);
    const r2 = await svc.confirm(token);
    await svc._flushBackground();
    assert.equal(r2.status, 'already');
    assert.equal(sent.filter((m) => /Welcome/.test(m.subject)).length, 1);
  });

  it('concurrent confirms: one transition, one welcome', async () => {
    await setSettings({ 'welcome.enabled': true });
    await signup('c2@x.co');
    const token = tokenFromConfirmEmail(sent[0]);
    const rs = await Promise.all([svc.confirm(token), svc.confirm(token), svc.confirm(token)]);
    await svc._flushBackground();
    assert.equal(rs.filter((r) => r.status === 'confirmed').length, 1);
    assert.equal(sent.filter((m) => /Welcome/.test(m.subject)).length, 1);
  });

  it('expired after 7 days', async () => {
    await signup('e@x.co');
    await Sub.updateOne({ email: 'e@x.co' }, { confirmSentAt: new Date(Date.now() - 8 * 86400000) });
    assert.equal((await svc.confirm(tokenFromConfirmEmail(sent[0]))).status, 'expired');
    assert.equal((await Sub.findOne({ email: 'e@x.co' })).status, 'pending');
  });

  it('invalid tokens', async () => {
    assert.equal((await svc.confirm('nope')).status, 'invalid');
    assert.equal((await svc.confirm({ $ne: null })).status, 'invalid');
    assert.equal((await svc.confirm('a'.repeat(64))).status, 'invalid');
  });

  it('an old confirm link never resubscribes someone who unsubscribed', async () => {
    await signup('o@x.co');
    const token = tokenFromConfirmEmail(sent[0]);
    await svc.confirm(token);
    const s = await Sub.findOne({ email: 'o@x.co' });
    await svc.unsubscribe(s.unsubToken);
    assert.equal((await svc.confirm(token)).status, 'invalid');
    assert.equal((await Sub.findOne({ email: 'o@x.co' })).status, 'unsubscribed');
  });
});

describe('unsubscribe / resubscribe', () => {
  async function seed(status = 'subscribed') {
    const sub = await Sub.create({ email: `${status}@x.co`, status, unsubToken: randomToken() });
    const camp = await Campaign.create({ subject: 'Issue 1' });
    const send = await Send.create({ campaignId: camp._id, subscriberId: sub._id, email: sub.email, status: 'sent' });
    return { sub, camp, send };
  }

  it('subscribed -> unsubscribed with campaign attribution; idempotent', async () => {
    const { sub, camp, send } = await seed();
    const r = await svc.unsubscribe(sub.unsubToken, { reason: 'Too many', sendId: String(send._id) });
    assert.equal(r.status, 'unsubscribed');
    assert.equal(r.changed, true);
    const s = await Sub.findById(sub._id);
    assert.equal(s.status, 'unsubscribed');
    assert.equal(s.unsubscribeReason, 'Too many');
    assert.equal(String(s.unsubscribeCampaignId), String(camp._id));
    const firstAt = (await Send.findById(send._id)).unsubscribedAt;
    assert.ok(firstAt);
    const r2 = await svc.unsubscribe(sub.unsubToken, { sendId: String(send._id) });
    assert.equal(r2.status, 'unsubscribed');
    assert.equal(r2.changed, false);
    assert.equal((await Send.findById(send._id)).unsubscribedAt.getTime(), firstAt.getTime());
  });

  it('a reason sent after the one-click is recorded', async () => {
    const { sub } = await seed();
    await svc.unsubscribe(sub.unsubToken);
    await svc.unsubscribe(sub.unsubToken, { reason: 'Not relevant' });
    assert.equal((await Sub.findById(sub._id)).unsubscribeReason, 'Not relevant');
  });

  it("someone else's sendId is not attributed", async () => {
    const { sub } = await seed();
    const other = await seed('pending');
    await svc.unsubscribe(sub.unsubToken, { sendId: String(other.send._id) });
    assert.equal((await Sub.findById(sub._id)).unsubscribeCampaignId, null);
    assert.equal((await Send.findById(other.send._id)).unsubscribedAt, null);
  });

  it('bounced / complained keep their status', async () => {
    const b = await seed('bounced');
    const r = await svc.unsubscribe(b.sub.unsubToken);
    assert.equal(r.status, 'unsubscribed');
    assert.equal((await Sub.findById(b.sub._id)).status, 'bounced');
  });

  it('invalid token', async () => {
    assert.equal((await svc.unsubscribe('x')).status, 'invalid');
    assert.equal((await svc.unsubscribe(randomToken())).status, 'invalid');
  });

  it('resubscribe only from unsubscribed', async () => {
    const { sub } = await seed();
    assert.equal((await svc.resubscribe(sub.unsubToken)).status, 'conflict');
    await svc.unsubscribe(sub.unsubToken);
    const r = await svc.resubscribe(sub.unsubToken, { ip: '9.9.9.9' });
    assert.equal(r.status, 'subscribed');
    const s = await Sub.findById(sub._id);
    assert.equal(s.status, 'subscribed');
    assert.equal(s.consent.ip, '9.9.9.9');
    const b = await seed('complained');
    const rb = await svc.resubscribe(b.sub.unsubToken);
    assert.equal(rb.status, 'conflict');
    assert.equal(rb.current, 'complained');
    assert.equal((await svc.resubscribe('bad')).status, 'invalid');
  });
});

describe('admin operations', () => {
  it('create: subscribed (no email) and pending (confirmation), 409 on existing', async () => {
    const a = await svc.create({ email: 'Admin1@x.co', name: 'A', tags: ['VIP', 'vip', 'Early Bird'], status: 'subscribed', by: 'boss@x.co' });
    assert.equal(a.subscriber.status, 'subscribed');
    assert.deepEqual(a.subscriber.tags, ['vip', 'early-bird']);
    assert.equal(a.subscriber.consent.by, 'boss@x.co');
    assert.equal(a.subscriber.source, 'admin');
    assert.equal(sent.length, 0);
    const p = await svc.create({ email: 'admin2@x.co', status: 'pending', by: 'boss@x.co' });
    assert.equal(p.subscriber.status, 'pending');
    assert.equal(p.emailSent, true);
    assert.equal(sent.length, 1);
    await assert.rejects(svc.create({ email: 'admin1@x.co' }), (e) => e.status === 409 && e.code === 'exists');
    await assert.rejects(svc.create({ email: 'x@x.co', status: 'unsubscribed' }), (e) => e.status === 400);
  });

  it('create never revives a suppressed address', async () => {
    await Sub.create({ email: 'gone@x.co', status: 'unsubscribed', unsubToken: randomToken() });
    await assert.rejects(svc.create({ email: 'gone@x.co' }), (e) => e.status === 409);
    assert.equal((await Sub.findOne({ email: 'gone@x.co' })).status, 'unsubscribed');
  });

  it('update: name/tags, unsubscribe only; resubscribe refused', async () => {
    const { subscriber } = await svc.create({ email: 'u1@x.co' });
    const r = await svc.update(subscriber.id, { name: '  New\nName ', tags: ['a', 'B'] });
    assert.equal(r.subscriber.name, 'New Name');
    assert.deepEqual(r.subscriber.tags, ['a', 'b']);
    const r2 = await svc.update(subscriber.id, { status: 'unsubscribed' });
    assert.equal(r2.subscriber.status, 'unsubscribed');
    assert.equal(r2.subscriber.unsubscribeReason, 'Removed by an admin');
    await assert.rejects(svc.update(subscriber.id, { status: 'subscribed' }), (e) => e.status === 400);
    assert.equal((await Sub.findById(subscriber.id)).status, 'unsubscribed');
    assert.equal(await svc.update('507f1f77bcf86cd799439011', { name: 'x' }), null);
  });

  it('sendConfirmation: unsubscribed -> pending + email; 409 for subscribed/bounced; 429 on a double click', async () => {
    const { subscriber } = await svc.create({ email: 'sc@x.co' });
    await assert.rejects(svc.sendConfirmation(subscriber.id), (e) => e.status === 409);
    await svc.update(subscriber.id, { status: 'unsubscribed' });
    const r = await svc.sendConfirmation(subscriber.id);
    assert.equal(r.subscriber.status, 'pending');
    assert.equal(r.emailSent, true);
    assert.equal(sent.length, 1);
    await assert.rejects(svc.sendConfirmation(subscriber.id), (e) => e.status === 429);
    const b = await Sub.create({ email: 'bb@x.co', status: 'bounced', unsubToken: randomToken() });
    await assert.rejects(svc.sendConfirmation(String(b._id)), (e) => e.status === 409);
    // The confirmation link works and lands on subscribed.
    assert.equal((await svc.confirm(tokenFromConfirmEmail(sent[0]))).status, 'confirmed');
  });

  it('list: filters, search, sort, pagination', async () => {
    for (let i = 0; i < 30; i++) {
      await Sub.create({ email: `l${String(i).padStart(2, '0')}@x.co`, name: i === 7 ? 'Special Person' : '', status: i % 3 === 0 ? 'pending' : 'subscribed', tags: i < 5 ? ['vip'] : [], unsubToken: randomToken() });
    }
    const all = await svc.list({});
    assert.equal(all.pagination.total, 30);
    assert.equal(all.subscribers.length, 25);
    assert.equal(all.pagination.pages, 2);
    assert.equal((await svc.list({ status: 'pending' })).pagination.total, 10);
    assert.equal((await svc.list({ tag: 'VIP' })).pagination.total, 5);
    assert.equal((await svc.list({ q: 'special' })).subscribers[0].email, 'l07@x.co');
    assert.equal((await svc.list({ q: '.*' })).pagination.total, 0, 'search is literal, not a regex');
    assert.equal((await svc.list({ sort: 'email', limit: 1000 })).subscribers[0].email, 'l00@x.co');
    assert.equal((await svc.list({ limit: 1000 })).pagination.limit, 100);
  });

  it('get: profile + sends with campaign subject', async () => {
    const sub = await Sub.create({ email: 'g@x.co', status: 'subscribed', unsubToken: randomToken() });
    const camp = await Campaign.create({ subject: 'Hello issue' });
    await Send.create({ campaignId: camp._id, subscriberId: sub._id, email: sub.email, status: 'sent', sentAt: new Date() });
    const r = await svc.get(String(sub._id));
    assert.equal(r.subscriber.email, 'g@x.co');
    assert.equal(r.sends.length, 1);
    assert.equal(r.sends[0].subject, 'Hello issue');
    assert.ok(r.sends[0].sentAt);
    assert.equal(await svc.get('507f1f77bcf86cd799439011'), null);
  });

  it('remove: erases subscriber, sends and clicks only for that person', async () => {
    const camp = await Campaign.create({ subject: 'S' });
    const a = await Sub.create({ email: 'ra@x.co', status: 'subscribed', unsubToken: randomToken() });
    const b = await Sub.create({ email: 'rb@x.co', status: 'subscribed', unsubToken: randomToken() });
    const sa = await Send.create({ campaignId: camp._id, subscriberId: a._id, email: a.email });
    const sb = await Send.create({ campaignId: camp._id, subscriberId: b._id, email: b.email });
    await Click.create({ campaignId: camp._id, sendId: sa._id, url: 'https://a' });
    await Click.create({ campaignId: camp._id, sendId: sb._id, url: 'https://b' });
    const r = await svc.remove(String(a._id));
    assert.equal(r.email, 'ra@x.co');
    assert.equal(await Sub.countDocuments({ _id: a._id }), 0);
    assert.equal(await Send.countDocuments({ subscriberId: a._id }), 0);
    assert.equal(await Click.countDocuments({ sendId: sa._id }), 0);
    assert.equal(await Click.countDocuments({ sendId: sb._id }), 1);
    assert.equal(await Send.countDocuments({ subscriberId: b._id }), 1);
    assert.equal(await svc.remove(String(a._id)), null);
  });

  it('counts, tagCounts, growth', async () => {
    const day = (n) => new Date(Date.now() - n * 86400000);
    await Sub.create({ email: 'c1@x.co', status: 'subscribed', tags: ['a', 'b'], subscribedAt: day(0), unsubToken: randomToken() });
    await Sub.create({ email: 'c2@x.co', status: 'subscribed', tags: ['a'], subscribedAt: day(2), unsubToken: randomToken() });
    await Sub.create({ email: 'c3@x.co', status: 'unsubscribed', tags: ['a'], subscribedAt: day(40), unsubscribedAt: day(2), unsubToken: randomToken() });
    await Sub.create({ email: 'c4@x.co', status: 'pending', unsubToken: randomToken() });
    await Sub.create({ email: 'c5@x.co', status: 'bounced', unsubToken: randomToken() });
    assert.deepEqual(await svc.counts(), { total: 5, pending: 1, subscribed: 2, unsubscribed: 1, bounced: 1, complained: 0 });
    assert.deepEqual(await svc.tagCounts(), [{ tag: 'a', count: 3 }, { tag: 'b', count: 1 }]);
    const g = await svc.growth(30);
    assert.equal(g.length, 30);
    assert.equal(g[29].date, new Date().toISOString().slice(0, 10));
    assert.equal(g[29].subscribed, 1);
    assert.equal(g[27].subscribed, 1);
    assert.equal(g[27].unsubscribed, 1);
    assert.equal(g.reduce((n, d) => n + d.subscribed, 0), 2, 'the 40-day-old signup is outside the window');
    assert.equal((await svc.growth(7)).length, 7);
  });
});

describe('CSV import', () => {
  it('parses quoted fields, commas, escaped quotes, CRLF, BOM', () => {
    const rows = svc.parseCsv('﻿email,name\r\n"a@x.co","Doe, ""J"""\r\nb@x.co,"multi\nline"\n');
    assert.deepEqual(rows.map((r) => r.cells), [['email', 'name'], ['a@x.co', 'Doe, "J"'], ['b@x.co', 'multi\nline']]);
    assert.deepEqual(rows.map((r) => r.line), [1, 2, 3]);
  });

  it('header detection, first/last name, tags, de-dup, invalid rows', async () => {
    const csv = 'Email,First Name,Last Name,Tags\nA@x.co,Ann,Lee,vip;early\nbad-email,X,Y,\na@x.co,Dup,Row,\nb@x.co,,,news|vip\n\n';
    const r = await svc.importCsv({ csv, tags: ['Imported'], status: 'subscribed', by: 'boss@x.co' });
    assert.equal(r.created, 2);
    assert.deepEqual(r.skipped, { invalid: 1, duplicate: 1, suppressed: 0 });
    assert.deepEqual(r.errors.map((e) => [e.line, e.reason]), [[3, 'Invalid email address'], [4, 'Duplicate in this file']]);
    const a = await Sub.findOne({ email: 'a@x.co' }).lean();
    assert.equal(a.name, 'Ann Lee');
    assert.deepEqual(a.tags.sort(), ['early', 'imported', 'vip']);
    assert.equal(a.source, 'import');
    assert.equal(a.status, 'subscribed');
    assert.equal(a.consent.by, 'boss@x.co');
    assert.deepEqual((await Sub.findOne({ email: 'b@x.co' }).lean()).tags.sort(), ['imported', 'news', 'vip']);
    assert.equal(sent.length, 0);
  });

  it('no header: first column email, second name; semicolon files', async () => {
    const r = await svc.importCsv({ csv: 'c@x.co,Cee\nd@x.co\n' });
    assert.equal(r.created, 2);
    assert.equal((await Sub.findOne({ email: 'c@x.co' })).name, 'Cee');
    const r2 = await svc.importCsv({ csv: 'email;name;tags\ne@x.co;Doe, E;a|b\n' });
    assert.equal(r2.created, 1);
    const e = await Sub.findOne({ email: 'e@x.co' }).lean();
    assert.equal(e.name, 'Doe, E');
    assert.deepEqual(e.tags.sort(), ['a', 'b']);
  });

  it('existing: adds tags, fills empty name, never changes status; suppressed untouched', async () => {
    await Sub.create({ email: 'ex@x.co', name: '', status: 'pending', tags: ['old'], unsubToken: randomToken() });
    await Sub.create({ email: 'keep@x.co', name: 'Kept', status: 'subscribed', tags: [], unsubToken: randomToken() });
    await Sub.create({ email: 'un@x.co', status: 'unsubscribed', tags: [], unsubToken: randomToken() });
    await Sub.create({ email: 'bo@x.co', status: 'bounced', tags: [], unsubToken: randomToken() });
    await Sub.create({ email: 'same@x.co', name: 'S', status: 'subscribed', tags: ['t'], unsubToken: randomToken() });
    const csv = 'email,name,tags\nex@x.co,Ex Name,new\nkeep@x.co,Other,\nun@x.co,U,vip\nbo@x.co,B,\nsame@x.co,S2,t\n';
    const r = await svc.importCsv({ csv, status: 'subscribed' });
    assert.equal(r.created, 0);
    assert.equal(r.updated, 1);
    assert.deepEqual(r.skipped, { invalid: 0, duplicate: 2, suppressed: 2 });
    const ex = await Sub.findOne({ email: 'ex@x.co' }).lean();
    assert.equal(ex.status, 'pending');
    assert.equal(ex.name, 'Ex Name');
    assert.deepEqual(ex.tags.sort(), ['new', 'old']);
    assert.equal((await Sub.findOne({ email: 'keep@x.co' })).name, 'Kept');
    const un = await Sub.findOne({ email: 'un@x.co' }).lean();
    assert.equal(un.status, 'unsubscribed');
    assert.deepEqual(un.tags, []);
    assert.equal((await Sub.findOne({ email: 'bo@x.co' })).status, 'bounced');
  });

  it('pending import sends one confirmation per new row; capped at 500 rows', async () => {
    const r = await svc.importCsv({ csv: 'p1@x.co\np2@x.co\n', status: 'pending' });
    assert.equal(r.created, 2);
    assert.equal(r.confirmationsSent, 2);
    assert.equal(sent.length, 2);
    assert.equal((await Sub.findOne({ email: 'p1@x.co' })).status, 'pending');
    const big = Array.from({ length: 501 }, (_, i) => `q${i}@x.co`).join('\n');
    await assert.rejects(svc.importCsv({ csv: big, status: 'pending' }), (e) => e.status === 400);
    assert.equal(await Sub.countDocuments({ email: /^q/ }), 0);
  });

  it('limits: 5 MB, 20,000 rows, empty', async () => {
    await assert.rejects(svc.importCsv({ csv: 'a'.repeat(5 * 1024 * 1024 + 1) }), (e) => e.status === 400 && /5 MB/.test(e.message));
    const rows = Array.from({ length: 20001 }, (_, i) => `r${i}@x.co`).join('\n');
    await assert.rejects(svc.importCsv({ csv: rows }), (e) => e.status === 400 && /20,000/.test(e.message));
    await assert.rejects(svc.importCsv({ csv: '   ' }), (e) => e.status === 400);
    await assert.rejects(svc.importCsv({ csv: 123 }), (e) => e.status === 400);
  });

  it('errors list is capped at 50', async () => {
    const csv = Array.from({ length: 80 }, (_, i) => `bad${i}`).join('\n');
    const r = await svc.importCsv({ csv });
    assert.equal(r.skipped.invalid, 80);
    assert.equal(r.errors.length, 50);
  });
});

describe('CSV export', () => {
  it('columns, quoting, formula guard, filters', async () => {
    await Sub.create({ email: 'z@x.co', name: '=HYPERLINK("http://evil","x")', status: 'subscribed', tags: ['a', 'b'], unsubToken: randomToken(), confirmedAt: new Date('2026-01-02T03:04:05Z') });
    await Sub.create({ email: 'y@x.co', name: 'Doe, "Jo"', status: 'unsubscribed', unsubToken: randomToken() });
    await Sub.create({ email: 'w@x.co', name: '@cmd', status: 'subscribed', unsubToken: randomToken() });
    const csv = await svc.exportCsv({});
    assert.ok(csv.startsWith('﻿email,name,status,tags,source,created_at,confirmed_at,unsubscribed_at\r\n'));
    assert.ok(csv.includes('z@x.co,"\'=HYPERLINK(""http://evil"",""x"")",subscribed,a;b,site,'));
    assert.ok(csv.includes('2026-01-02T03:04:05.000Z'));
    assert.ok(csv.includes('y@x.co,"Doe, ""Jo""",unsubscribed'));
    assert.ok(csv.includes("w@x.co,'@cmd,subscribed"));
    const only = await svc.exportCsv({ status: 'unsubscribed' });
    assert.equal(only.trim().split('\r\n').length, 2);
    // Round trip through our own importer.
    const back = svc.parseCsv(csv);
    assert.equal(back[1].cells[1], '\'=HYPERLINK("http://evil","x")');
  });

  it('csvCell guards every formula prefix', () => {
    for (const p of ['=', '+', '-', '@', '\t', '\r']) assert.ok(svc.csvCell(`${p}1`).replace(/^"/, '').startsWith("'"));
    assert.equal(svc.csvCell('plain'), 'plain');
    assert.equal(svc.csvCell(null), '');
  });
});

describe('tracking', () => {
  async function seedSend() {
    const sub = await Sub.create({ email: 't@x.co', status: 'subscribed', unsubToken: randomToken() });
    const camp = await Campaign.create({ subject: 'S' });
    const send = await Send.create({ campaignId: camp._id, subscriberId: sub._id, email: sub.email, status: 'sent', messageId: '<abc@newsletter.suparank.ai>', sentAt: new Date() });
    return { sub, camp, send };
  }

  it('recordOpen: counts, first openedAt kept, subscriber lastOpenedAt', async () => {
    const { sub, send } = await seedSend();
    assert.equal(await tracking.recordOpen(String(send._id)), true);
    const first = (await Send.findById(send._id)).openedAt;
    await tracking.recordOpen(String(send._id));
    const s = await Send.findById(send._id);
    assert.equal(s.openCount, 2);
    assert.equal(s.openedAt.getTime(), first.getTime());
    assert.ok((await Sub.findById(sub._id)).lastOpenedAt);
    assert.equal(await tracking.recordOpen('nope'), false);
    assert.equal(await tracking.recordOpen('507f1f77bcf86cd799439011'), false);
  });

  it('recordClick: counts, implies an open, link row', async () => {
    const { sub, camp, send } = await seedSend();
    await tracking.recordClick(String(send._id), 'https://example.com/a');
    await tracking.recordClick(String(send._id), 'https://example.com/a');
    const s = await Send.findById(send._id);
    assert.equal(s.clickCount, 2);
    assert.ok(s.clickedAt);
    assert.ok(s.openedAt);
    assert.equal(s.openCount, 1);
    assert.equal(await Click.countDocuments({ campaignId: camp._id, url: 'https://example.com/a' }), 2);
    assert.ok((await Sub.findById(sub._id)).lastClickedAt);
  });

  it('brevo: hard bounce by message-id (with or without brackets)', async () => {
    const { sub, send } = await seedSend();
    const r = await tracking.handleBrevoEvents({ event: 'hard_bounce', email: 'T@x.co', 'message-id': 'abc@newsletter.suparank.ai' });
    assert.equal(r.processed, 1);
    assert.equal((await Sub.findById(sub._id)).status, 'bounced');
    const s = await Send.findById(send._id);
    assert.ok(s.bouncedAt);
    assert.equal(s.bounceType, 'hard');
  });

  it('brevo: three soft bounces in a row suppress; a delivery resets the streak', async () => {
    const { sub, send } = await seedSend();
    const soft = { event: 'soft_bounce', email: 't@x.co', 'message-id': '<abc@newsletter.suparank.ai>' };
    await tracking.handleBrevoEvents([soft, soft]);
    await tracking.handleBrevoEvents({ event: 'delivered', email: 't@x.co' });
    await tracking.handleBrevoEvents([soft, soft]);
    assert.equal((await Sub.findById(sub._id)).status, 'subscribed');
    assert.equal((await Send.findById(send._id)).bouncedAt, null);
    await tracking.handleBrevoEvents(soft);
    assert.equal((await Sub.findById(sub._id)).status, 'bounced');
    assert.ok((await Send.findById(send._id)).bouncedAt);
  });

  it('brevo: spam -> complained (even from unsubscribed); unsubscribed event; unknown ignored; never throws', async () => {
    const { sub, send } = await seedSend();
    await tracking.handleBrevoEvents({ event: 'unsubscribed', email: 't@x.co' });
    let s = await Sub.findById(sub._id);
    assert.equal(s.status, 'unsubscribed');
    assert.ok((await Send.findById(send._id)).unsubscribedAt, 'most recent send to the email is used');
    await tracking.handleBrevoEvents({ event: 'spam', email: 't@x.co' });
    s = await Sub.findById(sub._id);
    assert.equal(s.status, 'complained');
    assert.ok(s.complainedAt);
    const r = await tracking.handleBrevoEvents([null, 'x', { event: 'opened', email: 't@x.co' }, { event: 'hard_bounce', email: 'nobody@x.co' }]);
    assert.equal(r.failed, 0);
    assert.equal(r.processed, 0);
  });

  it('brevo: an unknown Message-ID suppresses; only a send from the last 3 days takes the bounce', async () => {
    const { sub, send } = await seedSend();
    await Send.updateOne({ _id: send._id }, { sentAt: new Date(Date.now() - 10 * 86400000) });
    await tracking.handleBrevoEvents({ event: 'hard_bounce', email: 't@x.co', 'message-id': '<password-reset-123@suparank.ai>' });
    assert.equal((await Sub.findById(sub._id)).status, 'bounced');
    assert.equal((await Send.findById(send._id)).bouncedAt, null, 'an old campaign is not blamed');
    await Send.updateOne({ _id: send._id }, { sentAt: new Date() });
    await tracking.handleBrevoEvents({ event: 'hard_bounce', email: 't@x.co', 'message-id': '<relay-rewritten@brevo>' });
    assert.ok((await Send.findById(send._id)).bouncedAt, 'a recent send is');
  });

  it('brevo: bounce never revives or downgrades a suppressed status', async () => {
    const sub = await Sub.create({ email: 'un2@x.co', status: 'unsubscribed', unsubToken: randomToken() });
    await tracking.handleBrevoEvents({ event: 'hard_bounce', email: 'un2@x.co' });
    assert.equal((await Sub.findById(sub._id)).status, 'unsubscribed');
  });

  it('brevo: soft bounces only add up inside a 30-day window', async () => {
    const { sub } = await seedSend();
    const soft = { event: 'soft_bounce', email: 't@x.co', 'message-id': '<abc@newsletter.suparank.ai>' };
    await tracking.handleBrevoEvents([soft, soft]);
    let s = await Sub.findById(sub._id).lean();
    assert.equal(s.softBounceCount, 2);
    assert.ok(s.softBounceAt);
    assert.ok(s.lastSoftBounceAt);
    // The window opened 31 days ago: the next soft bounce starts a new one.
    await Sub.updateOne({ _id: sub._id }, { $set: { softBounceAt: new Date(Date.now() - 31 * 86400000) } });
    await tracking.handleBrevoEvents(soft);
    s = await Sub.findById(sub._id).lean();
    assert.equal(s.softBounceCount, 1);
    assert.equal(s.status, 'subscribed');
    assert.ok(Date.now() - s.softBounceAt.getTime() < 60000, 'new window starts now');
    // Two more inside the new window: 3 -> bounced.
    await tracking.handleBrevoEvents([soft, soft]);
    assert.equal((await Sub.findById(sub._id)).status, 'bounced');
  });

  it('brevo: no Message-ID match -> the subscriber\'s most recent send of the last 3 days, never an older one', async () => {
    const { sub, send } = await seedSend();
    await Send.updateOne({ _id: send._id }, { sentAt: new Date(Date.now() - 10 * 86400000) });
    // No message-id at all, old send only: suppressed, the old send untouched.
    await tracking.handleBrevoEvents({ event: 'spam', email: 't@x.co' });
    assert.equal((await Sub.findById(sub._id)).status, 'complained');
    assert.equal((await Send.findById(send._id)).complainedAt, null);
    // A recent send of the same person takes the next event (by subscriberId).
    const camp2 = await Campaign.create({ subject: 'S2' });
    const recent = await Send.create({ campaignId: camp2._id, subscriberId: sub._id, email: 'renamed@x.co', status: 'sent', sentAt: new Date() });
    await Sub.updateOne({ _id: sub._id }, { $set: { status: 'subscribed' } });
    await tracking.handleBrevoEvents({ event: 'hard_bounce', email: 't@x.co' });
    assert.ok((await Send.findById(recent._id)).bouncedAt, 'found through the subscriber, not the send email');
    assert.equal((await Send.findById(send._id)).bouncedAt, null);
  });

  it('caps writes per send: counters stop at the cap, link rows after 50 clicks', async () => {
    const { send } = await seedSend();
    await Send.updateOne({ _id: send._id }, { $set: { clickCount: tracking.LINK_ROWS_PER_SEND, clickedAt: new Date(), openedAt: new Date(), openCount: 1 } });
    assert.equal(await tracking.recordClick(String(send._id), 'https://example.com/a'), true);
    assert.equal((await Send.findById(send._id)).clickCount, tracking.LINK_ROWS_PER_SEND + 1);
    assert.equal(await Click.countDocuments({ sendId: send._id }), 0, 'no link row past 50 clicks');
    await Send.updateOne({ _id: send._id }, { $set: { clickCount: tracking.COUNTER_CAP, openCount: tracking.COUNTER_CAP } });
    assert.equal(await tracking.recordClick(String(send._id), 'https://example.com/a'), false);
    assert.equal(await tracking.recordOpen(String(send._id)), false);
    const s = await Send.findById(send._id);
    assert.equal(s.clickCount, tracking.COUNTER_CAP);
    assert.equal(s.openCount, tracking.COUNTER_CAP);
  });

  it('a click under 50 still writes its link row', async () => {
    const { send } = await seedSend();
    await Send.updateOne({ _id: send._id }, { $set: { clickCount: tracking.LINK_ROWS_PER_SEND - 1 } });
    await tracking.recordClick(String(send._id), 'https://example.com/b');
    assert.equal(await Click.countDocuments({ sendId: send._id }), 1);
  });
});

describe('suppression tombstone (GDPR erase)', () => {
  const Suppression = require(path.join(SRC, 'models/NewsletterSuppression.js'));
  const hash = Suppression.hashEmail;

  async function erase(email, status = 'subscribed') {
    const sub = await Sub.create({ email, status, unsubToken: randomToken() });
    await svc.remove(String(sub._id));
  }

  it('erase writes a hashed tombstone for every address, reason = suppressed status else erased', async () => {
    await erase('plain@x.co');
    await erase('gone@x.co', 'unsubscribed');
    await erase('hb@x.co', 'bounced');
    await erase('spam@x.co', 'complained');
    await erase('pend@x.co', 'pending');
    const rows = await Suppression.find({}).lean();
    assert.equal(rows.length, 5);
    const reason = async (e) => (await Suppression.findOne({ emailHash: hash(e) }).lean()).reason;
    assert.equal(await reason('plain@x.co'), 'erased');
    assert.equal(await reason('gone@x.co'), 'unsubscribed');
    assert.equal(await reason('hb@x.co'), 'bounced');
    assert.equal(await reason('spam@x.co'), 'complained');
    assert.equal(await reason('pend@x.co'), 'erased');
    // The address itself is not stored in clear anywhere in the tombstone.
    assert.ok(rows.every((r) => /^[a-f0-9]{64}$/.test(r.emailHash) && !JSON.stringify(r).includes('@')));
    assert.equal(hash(' Plain@X.co '), hash('plain@x.co'), 'normalized before hashing');
  });

  it('admin create -> 409 suppressed', async () => {
    await erase('back@x.co', 'unsubscribed');
    await assert.rejects(svc.create({ email: 'BACK@x.co', status: 'subscribed', by: 'a@x.co' }), (e) => {
      assert.equal(e.status, 409);
      assert.equal(e.code, 'suppressed');
      assert.equal(e.message, 'This address asked not to be emailed. Only the person can sign up again, through the form on your site.');
      return true;
    });
    assert.equal(await Sub.countDocuments({ email: 'back@x.co' }), 0);
  });

  it('CSV import skips tombstoned addresses as suppressed with an error row', async () => {
    await erase('t1@x.co');
    const r = await svc.importCsv({ csv: 'email\nt1@x.co\nnew1@x.co\n', status: 'subscribed' });
    assert.equal(r.created, 1);
    assert.deepEqual(r.skipped, { invalid: 0, duplicate: 0, suppressed: 1 });
    assert.deepEqual(r.errors, [{ line: 2, email: 't1@x.co', reason: 'Not added: this person asked not to be emailed' }]);
    assert.equal(await Sub.countDocuments({ email: 't1@x.co' }), 0);
  });

  it('public signup is allowed but forced through double opt-in; confirming removes the tombstone', async () => {
    await setSettings({ doubleOptIn: false });
    await erase('again@x.co');
    const r = await signup('again@x.co');
    assert.deepEqual(r, { ok: true, doubleOptIn: false }, 'same generic answer as any address');
    const s = await Sub.findOne({ email: 'again@x.co' }).lean();
    assert.equal(s.status, 'pending', 'pending even with double opt-in off');
    assert.equal(sent.length, 1);
    assert.match(sent[0].subject, /Confirm/);
    assert.equal(await Suppression.countDocuments({ emailHash: hash('again@x.co') }), 1, 'kept until confirmed');
    const c = await svc.confirm(tokenFromConfirmEmail(sent[0]));
    assert.equal(c.status, 'confirmed');
    assert.equal(await Suppression.countDocuments({ emailHash: hash('again@x.co') }), 0);
    // A non-tombstoned address with double opt-in off is subscribed at once.
    await signup('fresh@x.co');
    assert.equal((await Sub.findOne({ email: 'fresh@x.co' })).status, 'subscribed');
  });
});
