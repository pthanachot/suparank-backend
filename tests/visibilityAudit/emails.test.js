'use strict';
/**
 * The two emails of AI Audits (aud/SPEC.md D10, D16), rendered through the
 * real template code with a fake mailbox. The prospect: one email, the
 * agency's brand, a stop link, nothing they typed except the website. The
 * agency: the result and how to reach the person, 20 a day at most.
 */
const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { mailbox, oid, setBrand, restoreBrand, seedAgency, seedLead, seedAudit, seedUser } = require('./helpers/comms');
const { connect, clear, disconnect } = require('../helpers/memoryMongo');
const PublicToolUsage = require('../../src/models/PublicToolUsage');
const { counterKey } = require('../../src/services/publicToolsService');
const User = require('../../src/models/User');
const VisibilityAudit = require('../../src/models/VisibilityAudit');
const VisibilityAuditSuppression = require('../../src/models/VisibilityAuditSuppression');
const reportEmailService = require('../../src/services/reportEmailService');
const systemSettingsService = require('../../src/services/systemSettingsService');
const emails = require('../../src/services/visibilityAudit/emails');
const config = require('../../src/services/visibilityAudit/config');
const { factsOf } = require('../../src/services/visibilityAudit/facts');

const real = { getSettings: systemSettingsService.getSettings, error: console.error };
const HOUR = 60 * 60 * 1000;
let world;

const stateOf = async (audit) => (await VisibilityAudit.findById(audit._id).lean()).prospectEmail;
const sendReady = (lead, audit, now) => emails.sendReportReady({
  audit, lead, org: world.org, page: world.page, ...(now ? { now } : {}),
});
const textOf = (html) => html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

before(async () => {
  await connect();
  await VisibilityAuditSuppression.syncIndexes();
  await PublicToolUsage.syncIndexes();
}, { timeout: 180000 });
after(async () => {
  restoreBrand();
  await disconnect();
});
beforeEach(async () => {
  await clear();
  mailbox.sent.length = 0;
  mailbox.fail = null;
  setBrand('full');
  systemSettingsService.getSettings = () => ({ emailNotificationsEnabled: true });
  world = await seedAgency();
});
afterEach(() => {
  systemSettingsService.getSettings = real.getSettings;
  console.error = real.error;
});

describe('the stop link', () => {
  test('stops one address for one agency, and is safe to repeat', async () => {
    const token = emails.signStopToken(world.org._id, ' Dana@Riverside-Plumbing.test ');
    assert.deepEqual(await emails.stopInfo(token), {
      organizationId: String(world.org._id), email: 'dana@riverside-plumbing.test', emailMasked: 'd***@riverside-plumbing.test', stopped: false,
    });
    assert.deepEqual(await Promise.all([emails.stop(token), emails.stop(token)]), [{ ok: true }, { ok: true }]);
    assert.equal((await emails.stopInfo(token)).stopped, true);
    assert.equal(await VisibilityAuditSuppression.countDocuments(), 1);
    assert.equal((await emails.stopInfo(emails.signStopToken(oid(), 'dana@riverside-plumbing.test'))).stopped, false);
  });

  test('a changed token, a token of another email type and junk are refused', async () => {
    const good = emails.signStopToken(world.org._id, 'dana@riverside-plumbing.test');
    const [, signature] = good.split('.');
    const forged = `${Buffer.from(JSON.stringify({ o: String(world.org._id), e: 'boss@else.test' })).toString('base64url')}.${signature}`;
    const other = reportEmailService.signUnsubscribeToken(world.org._id, 'dana@riverside-plumbing.test');
    for (const bad of [forged, other, `${good}x`, good.slice(0, -1), '', 'a.b', null, { a: 1 }]) {
      assert.equal(await emails.stopInfo(bad), null);
      assert.equal(await emails.stop(bad), null);
    }
    assert.equal(await VisibilityAuditSuppression.countDocuments(), 0);
  });
});

describe('to the prospect', () => {
  test('white label: the agency name everywhere, never the platform', async () => {
    const lead = await seedLead(world.org._id);
    const { audit, token } = await seedAudit(lead);
    assert.equal(await sendReady(lead, audit), 'sent');
    const [mail] = mailbox.sent;
    assert.equal(mail.to, 'dana@riverside-plumbing.test');
    assert.equal(mail.subject, 'Your AI visibility report for riverside-plumbing.test');
    assert.equal(mail.fromName, 'Northwind');
    assert.equal(mail.replyTo, 'hello@northwind.test');
    assert.equal(mail.brandStrict, true);
    assert.ok(mail.html.includes(`https://app.northwind.test/audit/r/${token}`));
    assert.ok(mail.html.includes('Prepared for you by Northwind Media LLC. Questions? Reply to this email.'));
    assert.ok(mail.html.includes('100 Main Street, Austin, TX 78701'));
    assert.match(mail.html, /#0F766E/);
    assert.doesNotMatch(JSON.stringify(mail), /suparank/i);
    assert.doesNotMatch(mail.html, /\{\{/, 'no empty placeholder');
    assert.deepEqual([(await stateOf(audit)).state, (await stateOf(audit)).attempts], ['sent', 1]);
  });

  test('white label with nothing saved yet: the organization name, never the platform', async () => {
    setBrand('bare');
    const lead = await seedLead(world.org._id);
    const { audit } = await seedAudit(lead);
    assert.equal(await sendReady(lead, audit), 'sent');
    const [mail] = mailbox.sent;
    assert.equal(mail.fromName, 'Northwind Media');
    // Without a domain of its own the links are on the app's host.
    assert.doesNotMatch(textOf(mail.html), /suparank/i);
    assert.doesNotMatch(mail.html, /<img/, 'no platform logo');
  });

  test('Pro: the report brand in the header, the From name and the button', async () => {
    setBrand('report');
    const lead = await seedLead(world.org._id);
    const { audit } = await seedAudit(lead);
    await sendReady(lead, audit);
    const [mail] = mailbox.sent;
    assert.equal(mail.fromName, 'Harbor SEO');
    assert.doesNotMatch(mail.html, /<img/, 'no logo saved: no platform logo in its place');
    assert.match(mail.html, /Harbor SEO/);
    assert.match(mail.html, /bgcolor="#7C3AED"/);
    assert.doesNotMatch(textOf(mail.html), /suparank/i);
    assert.equal(mail.replyTo, undefined, 'the login address of the owner is never shown');
    assert.doesNotMatch(mail.html, /Reply to this email/);
  });

  test('replies go to the address of the audit page when it has one', async () => {
    world = await seedAgency({ page: { replyToEmail: 'sales@northwind.test' } });
    const lead = await seedLead(world.org._id);
    const { audit } = await seedAudit(lead);
    await sendReady(lead, audit);
    assert.equal(mailbox.sent[0].replyTo, 'sales@northwind.test');
  });

  test('has the visible and the one click stop link', async () => {
    const lead = await seedLead(world.org._id);
    const { audit } = await seedAudit(lead);
    await sendReady(lead, audit);
    const { headers, html } = mailbox.sent[0];
    const token = headers['List-Unsubscribe'].match(/^<https:\/\/app\.northwind\.test\/api\/public\/visibility-audits\/stop\/(.+)>$/)[1];
    assert.equal(headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.ok(html.includes(`https://app.northwind.test/audit/stop/${token}`));
    assert.equal((await emails.stopInfo(token)).email, lead.email);
  });

  test('carries nothing else that was typed on the form', async () => {
    const lead = await seedLead(world.org._id, {
      businessName: 'WIN A PRIZE http://evil.test', contactName: 'Click http://evil.test', service: 'free money http://evil.test', area: 'evil.test',
    });
    const { audit } = await seedAudit(lead);
    await sendReady(lead, audit);
    assert.doesNotMatch(JSON.stringify(mailbox.sent[0]), /evil|PRIZE|money/);
  });

  test('never for a business the agency added itself', async () => {
    const lead = await seedLead(world.org._id, { source: 'agency' });
    const { audit } = await seedAudit(lead);
    assert.equal(await sendReady(lead, audit), null);
    assert.equal(mailbox.sent.length, 0);
    assert.equal((await stateOf(audit)).state, 'none');
  });

  test('skipped after a stop, on do not contact, on a link that is off and while emails are off', async () => {
    const expectSkip = async (leadFields = {}, auditFields = {}) => {
      const lead = await seedLead(world.org._id, leadFields);
      const { audit } = await seedAudit(lead, auditFields);
      assert.equal(await sendReady(lead, audit), 'skipped');
      assert.equal((await stateOf(audit)).state, 'skipped');
    };
    await emails.stop(emails.signStopToken(world.org._id, 'stopped@x.test'));
    await expectSkip({ email: 'stopped@x.test' });
    await expectSkip({ email: 'a@x.test', doNotContact: true });
    await expectSkip({ email: 'b@x.test' }, { revokedAt: new Date() });
    await expectSkip({ email: null });
    systemSettingsService.getSettings = () => ({ emailNotificationsEnabled: false });
    await expectSkip({ email: 'c@x.test' });
    assert.equal(mailbox.sent.length, 0);
  });

  test('one per lead, and one per address, agency and website in 24 hours', async () => {
    const t0 = new Date('2026-12-10T10:00:00Z');
    const at = (hours) => new Date(t0.getTime() + hours * HOUR);
    const lead = await seedLead(world.org._id);
    const first = await seedAudit(lead);
    assert.equal(await sendReady(lead, first.audit, t0), 'sent');
    assert.equal(await sendReady(lead, first.audit, t0), null, 'the same audit again');
    assert.equal(await sendReady(lead, (await seedAudit(lead)).audit, at(100)), 'skipped', 'the same lead later');

    // The same website for another service, as a new lead.
    const again = async (hours) => {
      const next = await seedLead(world.org._id, { service: `drain cleaning ${hours}` });
      return sendReady(next, (await seedAudit(next)).audit, at(hours));
    };
    assert.equal(await again(23), 'skipped');
    assert.equal(await again(25), 'sent');

    const elsewhere = await seedAgency();
    const theirs = await seedLead(elsewhere.org._id);
    const { audit } = await seedAudit(theirs);
    assert.equal(await emails.sendReportReady({ audit, lead: theirs, org: elsewhere.org, page: elsewhere.page, now: t0 }), 'sent');
  });

  test('a second website of the same person gets its report too, 3 a day at most', async () => {
    const t0 = new Date('2026-12-10T10:00:00Z');
    const ask = async (host, hours) => {
      const lead = await seedLead(world.org._id, { host });
      return sendReady(lead, (await seedAudit(lead)).audit, new Date(t0.getTime() + hours * HOUR));
    };
    assert.equal(config.PROSPECT_EMAILS_PER_DAY, 3);
    assert.deepEqual([await ask('one.test', 0), await ask('two.test', 1), await ask('three.test', 2)], ['sent', 'sent', 'sent']);
    assert.deepEqual(mailbox.sent.map((m) => m.subject), ['one.test', 'two.test', 'three.test'].map((host) => `Your AI visibility report for ${host}`));
    assert.equal(await ask('four.test', 3), 'skipped');
    assert.equal(await ask('two.test', 4), 'skipped');
    assert.equal(await ask('five.test', 24.5), 'sent', 'the first one is a day old');
  });

  test('audits of one address at the same moment: one email per website, 3 in all', async () => {
    const send = async (hosts) => {
      mailbox.sent.length = 0;
      const now = new Date();
      const email = `${hosts.length}@x.test`;
      const pairs = [];
      for (const host of hosts) {
        const lead = await seedLead(world.org._id, { host, email });
        pairs.push([lead, (await seedAudit(lead)).audit]);
      }
      const outcomes = await Promise.all(pairs.map(([lead, audit]) => sendReady(lead, audit, now)));
      assert.equal(mailbox.sent.length, outcomes.filter((o) => o === 'sent').length);
      return outcomes.sort();
    };
    assert.deepEqual(await send(['one.test', 'one.test', 'one.test']), ['sent', 'skipped', 'skipped']);
    assert.deepEqual(await send(['one.test', 'two.test', 'three.test', 'four.test']), ['sent', 'sent', 'sent', 'skipped']);
  });

  test('a failed send is tried 3 times, a refused address once', async () => {
    console.error = () => {};
    const lead = await seedLead(world.org._id);
    const { audit } = await seedAudit(lead);
    mailbox.fail = new Error('smtp down');
    for (const attempts of [1, 2, 3]) {
      assert.equal(await sendReady(lead, audit), attempts < 3 ? 'failed' : 'lost');
      assert.deepEqual([(await stateOf(audit)).state, (await stateOf(audit)).attempts], ['failed', attempts]);
    }
    assert.equal(await sendReady(lead, audit), null, 'no fourth try');

    const second = await seedLead(world.org._id, { email: 'bad@x.test' });
    const s = await seedAudit(second);
    mailbox.fail = Object.assign(new Error('no such user'), { code: 'INVALID_RECIPIENT' });
    assert.equal(await sendReady(second, s.audit), 'lost');
    assert.equal(await sendReady(second, s.audit), null);
  });

  // SEC-2: a form that is sent again and again must not mail strangers without end.
  describe('the daily caps', () => {
    const REPORT = 'visibility-audit-report-email';
    const today = () => new Date().toISOString().slice(0, 10);
    const count = async (who) => ((await PublicToolUsage.findOne({ key: counterKey(who, REPORT, today()) }).lean()) || { count: 0 }).count;
    const used = (who, n) => PublicToolUsage.create({ key: counterKey(who, REPORT, today()), count: n, expiresAt: new Date(Date.now() + 48 * HOUR) });
    let strangers = 0;
    const many = async (n) => {
      const pairs = [];
      for (let i = 0; i < n; i += 1) {
        const lead = await seedLead(world.org._id, { email: `stranger${strangers += 1}@x.test` });
        pairs.push([lead, (await seedAudit(lead)).audit]);
      }
      return pairs;
    };

    test('per agency: 50 at least, twice the cap of the page, also when all come at once', async () => {
      await used(`org:${world.org._id}`, 46);
      const pairs = await many(8);
      const outcomes = await Promise.all(pairs.map(([lead, audit]) => sendReady(lead, audit)));
      assert.deepEqual(outcomes.sort(), [...Array(4).fill('capped'), ...Array(4).fill('sent')]);
      assert.equal(mailbox.sent.length, 4);
      assert.equal(await count('platform'), 4, 'what one agency may not send takes nothing from the others');

      world.page = { ...world.page.toObject(), publicDailyCap: 100 };
      const [[lead, audit]] = await many(1);
      assert.equal(await sendReady(lead, audit), 'sent', 'a page with a higher cap may send more');

      const other = await seedAgency();
      const theirs = await seedLead(other.org._id);
      assert.equal(await emails.sendReportReady({ audit: (await seedAudit(theirs)).audit, lead: theirs, org: other.org, page: other.page }), 'sent');
    });

    test('for the platform: the email waits for its turn and loses no try', async () => {
      await used('platform', 2 * config.maxPublicRunsPerDay());
      const [[lead, audit]] = await many(1);
      assert.equal(await sendReady(lead, audit), 'later');
      assert.deepEqual([(await stateOf(audit)).state, (await stateOf(audit)).attempts], ['none', 0]);
      assert.equal(await count(`org:${world.org._id}`), 0);
      await PublicToolUsage.deleteMany({});
      assert.equal(await sendReady(lead, audit), 'sent');
    });

    test('an email that did not leave is not counted, one to an address that does not exist is', async () => {
      console.error = () => {};
      const [[a, first], [b, second]] = await many(2);
      mailbox.fail = new Error('smtp down');
      await sendReady(a, first);
      assert.deepEqual([await count(`org:${world.org._id}`), await count('platform')], [0, 0]);
      mailbox.fail = Object.assign(new Error('no such user'), { code: 'INVALID_RECIPIENT' });
      await sendReady(b, second);
      assert.deepEqual([await count(`org:${world.org._id}`), await count('platform')], [1, 1]);
    });

    test('the counters hold no address', async () => {
      const [[lead, audit]] = await many(1);
      await sendReady(lead, audit);
      const rows = await PublicToolUsage.find().lean();
      assert.equal(rows.length, 3);
      assert.doesNotMatch(JSON.stringify(rows), /stranger|x\.test/);
    });
  });

  test('a brand that cannot be read is a retry, not an email from the platform', async () => {
    console.error = () => {};
    const lead = await seedLead(world.org._id);
    const { audit } = await seedAudit(lead);
    setBrand('broken');
    assert.equal(await sendReady(lead, audit), 'failed');
    assert.equal(mailbox.sent.length, 0);
    setBrand('full');
    assert.equal(await sendReady(lead, audit), 'sent');
  });

  test('the log never has the address or the website', async () => {
    const lines = [];
    console.error = (...args) => lines.push(args.join(' '));
    const lead = await seedLead(world.org._id);
    const { audit } = await seedAudit(lead);
    mailbox.fail = new Error('550 5.1.1 <dana@riverside-plumbing.test>: user unknown');
    await sendReady(lead, audit);
    await emails.sendAgencyEmail({ kind: 'ready', lead, audit, org: world.org, page: world.page });
    assert.ok(lines.length >= 2);
    assert.doesNotMatch(lines.join('\n'), /riverside|dana/i);
  });
});

describe('to the agency', () => {
  const send = (kind, lead, audit = null) => emails.sendAgencyEmail({ kind, lead, audit, org: world.org, page: world.page });

  test('ready: the headline fact, the rival, the fix, the person, the line to say, the lead', async () => {
    const lead = await seedLead(world.org._id, { customerValue: 1200, currency: 'USD' });
    const { audit, token } = await seedAudit(lead);
    assert.deepEqual(await send('ready', lead, audit), { sent: 2, failed: 0, capped: false });
    assert.deepEqual(mailbox.sent.map((m) => m.to).sort(), [world.owner.email, world.admin.email].sort());
    const [mail] = mailbox.sent;
    assert.equal(mail.subject, 'New lead: riverside-plumbing.test, named in 2 of 36 AI answers');
    assert.equal(mail.replyTo, 'dana@riverside-plumbing.test');
    const text = textOf(mail.html);
    for (const part of [
      'Dana Smith', '+1 512 555 0100', 'Riverside Plumbing', 'emergency plumber in Austin', '2 of 36', 'score 6 of 100',
      'Radiant Plumbing, named in 19 answers', 'Let AI crawlers read your site', 'Worth 1,200 USD to them',
      'Radiant Plumbing was named in 19 of 36 answers, and you in 2.', 'Your reply goes to Dana Smith.',
    ]) assert.ok(text.includes(part), part);
    assert.ok(mail.html.includes('href="tel:+15125550100"'));
    assert.ok(mail.html.includes(`/workspace/${world.workspaceNumber}/ai-audits?lead=${lead._id}`));
    assert.ok(mail.html.includes(`/audit/r/${token}?agency=1`), 'our own look is not a visit');
    assert.doesNotMatch(mail.html, /\{\{/);
  });

  // Measured in Chrome at 390 px as well (notes/INT-BE.md). Without these rules
  // one long address makes the whole email wider than a phone.
  test('a long email address or website can wrap', async () => {
    const email = 'maximiliana.featherstonehaugh@featherstonehaugh-plumbing.test';
    const lead = await seedLead(world.org._id, { email, host: 'featherstonehaugh-plumbing.test', contactName: null });
    const { audit } = await seedAudit(lead);
    await send('ready', lead, audit);
    const { html } = mailbox.sent[0];
    const boxOf = (text) => html.slice(0, html.indexOf(text)).match(/<(?:td|h1|p)\b[^>]*>(?![\s\S]*<(?:td|h1|p)\b)/)[0];
    for (const text of [`>${email}</a>`, '>featherstonehaugh-plumbing.test</a>', 'New lead: featherstonehaugh', 'featherstonehaugh-plumbing.test asked for', 'Your reply goes to featherstonehaugh']) {
      // The hidden preview line comes first in the file.
      assert.ok(html.includes(text), text);
      assert.match(boxOf(text), /overflow-wrap:anywhere;word-break:break-word/, text);
    }
  });

  test('everything the prospect typed is escaped, and the subject stays one line', async () => {
    const lead = await seedLead(world.org._id, {
      contactName: '<img src=x onerror=alert(1)>', businessName: '"><script>alert(1)</script>', service: 'plumber\r\nBcc: x@y.test', phone: '"><b>1</b>',
    });
    const { audit } = await seedAudit(lead);
    await send('ready', lead, audit);
    const [mail] = mailbox.sent;
    assert.doesNotMatch(mail.html, /<script|<img src=x|<b>1/);
    assert.doesNotMatch(mail.subject, /[\r\n]/);
  });

  test('booking: two lines and the button', async () => {
    const lead = await seedLead(world.org._id);
    const { audit } = await seedAudit(lead);
    await send('booking', lead, audit);
    const [mail] = mailbox.sent;
    assert.equal(mail.subject, 'riverside-plumbing.test wants to book a call');
    const built = emails.buildAgencyEmail({ kind: 'booking', lead, audit });
    assert.equal(built.intro.split('<br />').length, 2);
    assert.equal(built.details + built.talkTrack, '');
    assert.match(textOf(mail.html), /Call \+1 512 555 0100 or reply to this email\./);
    assert.doesNotMatch(mail.html, /<table[^>]*border-collapse:collapse;border:1px/);
  });

  test('waiting and failed say what happened and what to do', async () => {
    const waiting = await seedLead(world.org._id, { waiting: true, waitingReason: 'allowance' });
    await send('waiting', waiting);
    assert.match(textOf(mailbox.sent[0].html), /audits for this month are used up.*select Run/);
    mailbox.sent.length = 0;
    await send('failed', waiting);
    assert.match(textOf(mailbox.sent[0].html), /did not finish, and it does not count against your plan/);
    assert.equal(mailbox.sent[0].subject, 'New lead: riverside-plumbing.test');
  });

  test('20 a day for all kinds together; the last one says so', async () => {
    const lead = await seedLead(world.org._id);
    const { audit } = await seedAudit(lead);
    const { AGENCY_LEAD_EMAILS_PER_DAY: max } = config;
    for (let i = 0; i < max; i += 1) {
      mailbox.sent.length = 0;
      await send(i % 2 ? 'booking' : 'ready', lead, audit);
      assert.equal(/last lead email today/.test(mailbox.sent[0].html), i === max - 1);
    }
    mailbox.sent.length = 0;
    assert.deepEqual(await send('ready', lead, audit), { sent: 0, failed: 0, capped: true });
    assert.equal(mailbox.sent.length, 0);
  });

  // SEC-2: 25 repeated checks used up the 20, and the next real lead came without an email.
  test('repeated checks and waiting leads have their own small caps, so a real lead always arrives', async () => {
    const lead = await seedLead(world.org._id);
    const repeated = (await seedAudit(lead, { startedAt: new Date(Date.now() - HOUR) })).audit;
    const { audit } = await seedAudit(lead);
    for (const [kind, of] of [['ready', repeated], ['waiting', null]]) {
      for (let i = 0; i < 5; i += 1) {
        mailbox.sent.length = 0;
        assert.equal((await send(kind, lead, of)).sent, 2);
        assert.equal(/last email of this kind today/.test(mailbox.sent[0].html), i === 4);
      }
      for (let i = 0; i < 20; i += 1) assert.equal((await send(kind, lead, of)).capped, true);
    }
    mailbox.sent.length = 0;
    assert.equal((await send('ready', lead, audit)).sent, 2);
    assert.doesNotMatch(mailbox.sent[0].html, /last (lead )?email/);
    assert.equal((await send('booking', lead, repeated)).sent, 2, 'a booking click is always real news');
  });

  test('people who turned notifications off, and the kill switch', async () => {
    await User.updateOne({ _id: world.admin._id }, { $set: { 'preferences.emailNotifications': false } });
    await seedUser('stranger@else.test');
    const lead = await seedLead(world.org._id);
    assert.equal((await send('waiting', lead)).sent, 1);
    assert.equal(mailbox.sent[0].to, world.owner.email);
    systemSettingsService.getSettings = () => ({ emailNotificationsEnabled: false });
    assert.equal((await send('waiting', lead)).sent, 0);
  });

  test('a lead without contact details, and a paused webhook', async () => {
    const lead = await seedLead(world.org._id, { email: null, contactName: null, phone: null });
    world.page = { ...world.page.toObject(), webhook: { enabled: true, url: 'https://x.test', pausedReason: 'gone' } };
    await send('booking', lead);
    const [mail] = mailbox.sent;
    assert.equal(mail.replyTo, undefined);
    assert.match(textOf(mail.html), /Open the lead to see how to reach them\./);
    assert.match(textOf(mail.html), /Your webhook is paused/);
  });
});

describe('the line to say', () => {
  const lead = { service: 'plumber', area: 'Austin' };
  const say = (facts) => emails.talkTrackFor(lead, { variant: 'low', named: 2, measured: 36, topRival: null, topRivalNamed: null, ...facts });

  test('fits the result and never promises a place', () => {
    const lines = [
      say({ topRival: 'Radiant', topRivalNamed: 19 }),
      say({ named: 30, variant: 'high', topRival: 'Radiant', topRivalNamed: 4 }),
      say({ named: 0, variant: 'no_business' }),
      say({ variant: 'not_enough' }),
      say({ named: null, measured: null }),
    ];
    assert.match(lines[0], /^We asked AI assistants for the best plumber in Austin\. Radiant was named in 19 of 36 answers, and you in 2/);
    const best = (service) => emails.talkTrackFor({ service, area: 'Austin' }, { variant: 'no_business', named: 0, measured: 36 }).match(/for (the best .+?)\. /)[1];
    assert.equal(best('Best plumber'), 'the best plumber in Austin');
    assert.equal(best('Emergency plumber'), 'the best emergency plumber in Austin');
    assert.equal(best('Dental Clinic'), 'the best dental clinic in Austin');
    assert.equal(best('HVAC repair'), 'the best HVAC repair in Austin');
    assert.equal(best('SEO agency'), 'the best SEO agency in Austin');
    assert.equal(best('Thai massage'), 'the best Thai massage in Austin');
    assert.match(lines[1], /named you in 30 of 36/);
    // T14: only offer to show the missing questions when the report has some.
    const strong = (facts) => say({ variant: 'high', topRival: 'Radiant', topRivalNamed: 4, ...facts });
    assert.match(strong({ named: 20, openQuestions: 2 }), /I can show you the questions where you are missing\.$/);
    assert.doesNotMatch(strong({ named: 30, openQuestions: 0 }), /missing/);
    assert.match(strong({ named: 30, openQuestions: 0 }), /which answers left you out\.$/);
    assert.match(strong({ named: 36, openQuestions: 0 }), /36 of 36 answers\. I can show you what they say about you\.$/);
    const facts = factsOf({ result: { summary: {}, openQuestions: [{ rivals: ['Radiant'] }, { rivals: ['ABC'] }] }, edits: { hiddenRivals: ['abc'] } });
    assert.equal(facts.openQuestions, 1, 'a question the report no longer shows is not offered');
    assert.match(lines[2], /named no business at all/);
    assert.match(lines[3], /Too few/);
    assert.equal(lines[4], lines[3]);
    for (const line of lines) assert.doesNotMatch(line, /guarantee|will name you|better than|[–—]/i);
  });
});
