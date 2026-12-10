/**
 * Report Builder v2, monthly email helpers (no database):
 *  - the stateless unsubscribe token: round trip, every tamper rejected,
 *    the secret precedence (REPORT_UNSUBSCRIBE_SECRET over ACCESS_TOKEN_SECRET),
 *  - the sealed share token (AES-GCM) round trip and tamper rejection,
 *  - masking, email validation, the schedule's virtual defaults,
 *  - the agency digest copy (escaped, no dashes, singular and plural),
 *  - the client email: unsubscribe link + List-Unsubscribe headers for
 *    contacts, none for the owner copy, template failure surfaces,
 *  - sendEmail's optional headers (merged with X-Mailin-track, CR/LF
 *    stripped, never overriding the tracking header),
 *  - the monthly_report default carries {{unsubscribeUrl}} and the
 *    defaults' revision date was bumped for it.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');

// These suites model months from 2026; open the launch cutoff (default 2026-12) for them.
process.env.REPORT_EMAIL_FIRST_PERIOD = process.env.REPORT_EMAIL_FIRST_PERIOD || '2000-01';
const assert = require('node:assert/strict');
const crypto = require('crypto');

const env = {};
before(() => {
  env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET;
  env.REPORT_UNSUBSCRIBE_SECRET = process.env.REPORT_UNSUBSCRIBE_SECRET;
  process.env.ACCESS_TOKEN_SECRET = 'access-secret-for-tests';
  delete process.env.REPORT_UNSUBSCRIBE_SECRET;
});
after(() => {
  for (const k of ['ACCESS_TOKEN_SECRET', 'REPORT_UNSUBSCRIBE_SECRET']) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
});

// ── sendEmail with a fake transport (installed before emailService loads) ──
const nodemailer = require('nodemailer');
const sentMail = [];
const realCreateTransport = nodemailer.createTransport;
nodemailer.createTransport = () => ({
  verify: async () => true,
  sendMail: async (opts) => {
    sentMail.push(opts);
    return { messageId: `<m${sentMail.length}@test>` };
  },
});
delete require.cache[require.resolve('../src/utils/emailService')];
const emailService = require('../src/utils/emailService');
nodemailer.createTransport = realCreateTransport;

const svc = require('../src/services/reportEmailService');
const emailPortalController = require('../src/controllers/emailPortalController');
const TriggerableEmailTemplate = require('../src/models/TriggerableEmailTemplate');
const brandService = require('../src/services/brandService');
const flagService = require('../src/services/flagService');
const systemSettingsService = require('../src/services/systemSettingsService');

const WS = '65a1b2c3d4e5f6a7b8c9d0e1';

describe('unsubscribe token', () => {
  it('round trips the workspace and the lowercased address', () => {
    const token = svc.signUnsubscribeToken(WS, '  Jane.Doe@Acme.COM ');
    assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.deepEqual(svc.verifyUnsubscribeToken(token), { workspaceId: WS, email: 'jane.doe@acme.com' });
  });

  it('is exactly base64url(JSON) + "." + base64url(HMAC-SHA256(sha256(label:secret), payload))', () => {
    const token = svc.signUnsubscribeToken(WS, 'a@b.co');
    const [payload, sig] = token.split('.');
    assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url').toString()), { w: WS, e: 'a@b.co' });
    const key = crypto.createHash('sha256').update('report-unsubscribe:access-secret-for-tests').digest();
    const expected = crypto.createHmac('sha256', key).update(payload).digest('base64url');
    assert.equal(sig, expected);
  });

  it('rejects a changed payload, a changed signature, junk and oversize input', () => {
    const token = svc.signUnsubscribeToken(WS, 'a@b.co');
    const [payload, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ w: WS, e: 'boss@b.co' })).toString('base64url');
    assert.equal(svc.verifyUnsubscribeToken(`${forged}.${sig}`), null, 'payload swapped');
    const flipped = sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A');
    assert.equal(svc.verifyUnsubscribeToken(`${payload}.${flipped}`), null, 'signature changed');
    assert.equal(svc.verifyUnsubscribeToken(`${payload}.${sig.slice(0, 10)}`), null, 'truncated signature');
    assert.equal(svc.verifyUnsubscribeToken(payload), null, 'no signature');
    assert.equal(svc.verifyUnsubscribeToken(`${payload}.${sig}.x`), null, 'extra part');
    assert.equal(svc.verifyUnsubscribeToken(''), null);
    assert.equal(svc.verifyUnsubscribeToken(null), null);
    assert.equal(svc.verifyUnsubscribeToken({}), null);
    assert.equal(svc.verifyUnsubscribeToken(`${'a'.repeat(700)}.${sig}`), null, 'oversize');
  });

  it('rejects a well-signed token whose payload is not a workspace + address', () => {
    const key = crypto.createHash('sha256').update('report-unsubscribe:access-secret-for-tests').digest();
    const sign = (obj) => {
      const p = Buffer.from(JSON.stringify(obj)).toString('base64url');
      return `${p}.${crypto.createHmac('sha256', key).update(p).digest('base64url')}`;
    };
    assert.ok(svc.verifyUnsubscribeToken(sign({ w: WS, e: 'ok@b.co' })), 'control: a valid shape passes');
    assert.equal(svc.verifyUnsubscribeToken(sign({ w: 'not-an-id', e: 'ok@b.co' })), null);
    assert.equal(svc.verifyUnsubscribeToken(sign({ w: WS, e: 'not an email' })), null);
    assert.equal(svc.verifyUnsubscribeToken(sign({ w: WS, e: 'UPPER@b.co' })), null, 'not normalized');
    assert.equal(svc.verifyUnsubscribeToken(sign([WS, 'ok@b.co'])), null);
  });

  it('a token signed under another secret is refused; REPORT_UNSUBSCRIBE_SECRET wins when set', () => {
    const before = svc.signUnsubscribeToken(WS, 'a@b.co');
    process.env.REPORT_UNSUBSCRIBE_SECRET = 'dedicated';
    try {
      assert.equal(svc.verifyUnsubscribeToken(before), null, 'old token dies with the secret');
      const now = svc.signUnsubscribeToken(WS, 'a@b.co');
      assert.notEqual(now, before);
      assert.ok(svc.verifyUnsubscribeToken(now));
    } finally {
      delete process.env.REPORT_UNSUBSCRIBE_SECRET;
    }
    assert.ok(svc.verifyUnsubscribeToken(before), 'back on ACCESS_TOKEN_SECRET');
  });

  it('no secret configured: signing throws, verifying answers null', () => {
    const saved = process.env.ACCESS_TOKEN_SECRET;
    const token = svc.signUnsubscribeToken(WS, 'a@b.co');
    delete process.env.ACCESS_TOKEN_SECRET;
    try {
      assert.throws(() => svc.signUnsubscribeToken(WS, 'a@b.co'), /secret/i);
      assert.equal(svc.verifyUnsubscribeToken(token), null);
    } finally {
      process.env.ACCESS_TOKEN_SECRET = saved;
    }
  });
});

describe('sealed share token', () => {
  it('round trips and never returns plain text in the sealed form', () => {
    const raw = crypto.randomBytes(32).toString('hex');
    const sealed = svc.sealSecret(raw);
    assert.ok(!sealed.includes(raw));
    assert.equal(svc.openSecret(sealed), raw);
    assert.notEqual(svc.sealSecret(raw), sealed, 'fresh IV each time');
  });

  it('a tampered or foreign value opens to null', () => {
    const sealed = svc.sealSecret('abc');
    const parts = sealed.split('.');
    const enc = Buffer.from(parts[3], 'base64url');
    enc[0] ^= 1;
    parts[3] = enc.toString('base64url');
    assert.equal(svc.openSecret(parts.join('.')), null);
    assert.equal(svc.openSecret('v2.a.b.c'), null);
    assert.equal(svc.openSecret(null), null);
    process.env.REPORT_UNSUBSCRIBE_SECRET = 'rotated';
    try {
      assert.equal(svc.openSecret(sealed), null, 'another secret cannot open it');
    } finally {
      delete process.env.REPORT_UNSUBSCRIBE_SECRET;
    }
  });
});

describe('addresses and defaults', () => {
  it('masks to first letter + domain', () => {
    assert.equal(svc.maskEmail('Jane.Doe@Acme.com'), 'j***@acme.com');
    assert.equal(svc.maskEmail('a@b.co'), 'a***@b.co');
    assert.equal(svc.maskEmail('broken'), '***');
  });

  it('validates addresses', () => {
    assert.ok(svc.isValidEmail('a@b.co'));
    for (const bad of ['', 'a', 'a@b', '@b.co', 'a b@c.co', 'a@b.co>', '<a@b.co>', `${'a'.repeat(250)}@b.co`, 7]) {
      assert.equal(svc.isValidEmail(bad), false, String(bad));
    }
  });

  it('virtual defaults: on, the 4th at 13:00 UTC, no approval, members and owner copy on', () => {
    const s = svc.effectiveSchedule(null);
    assert.deepEqual(
      { ...s, contacts: undefined },
      {
        enabled: true,
        sendDay: 4,
        sendHourUtc: 13,
        requireApproval: false,
        includeMembers: true,
        ownerCopy: true,
        contacts: undefined,
        sendDayFrom: null,
        enabledFromPeriod: null,
        version: 0,
        isDefault: true,
      }
    );
    assert.deepEqual(s.contacts, []);
  });

  it('late-change fields: kept when well formed, dropped otherwise', () => {
    const s = svc.effectiveSchedule({ sendDay: 5, sendDayFrom: { period: '2026-12', previousSendDay: 15, previousSendHourUtc: 13 }, enabledFromPeriod: '2027-01' });
    assert.deepEqual(s.sendDayFrom, { period: '2026-12', previousSendDay: 15, previousSendHourUtc: 13 });
    assert.equal(s.enabledFromPeriod, '2027-01');
    for (const bad of [{ period: '2026-13', previousSendDay: 15 }, { period: '2026-12', previousSendDay: 2 }, 'x', 7]) {
      assert.equal(svc.effectiveSchedule({ sendDayFrom: bad }).sendDayFrom, null, JSON.stringify(bad));
    }
    assert.equal(svc.effectiveSchedule({ sendDayFrom: { period: '2026-12', previousSendDay: 15 } }).sendDayFrom.previousSendHourUtc, null);
    assert.equal(svc.effectiveSchedule({ enabledFromPeriod: 'soon' }).enabledFromPeriod, null);
  });

  it('a row overrides the defaults; bad stored values fall back; version 0 still reads as default', () => {
    const s = svc.effectiveSchedule({ enabled: false, sendDay: 99, requireApproval: true, version: 3, contacts: [{ email: 'x@y.co' }] });
    assert.equal(s.enabled, false);
    assert.equal(s.sendDay, 4, 'out-of-range day falls back');
    assert.equal(s.requireApproval, true);
    assert.equal(s.version, 3);
    assert.equal(s.isDefault, false);
    assert.equal(svc.effectiveSchedule({ version: 0 }).isDefault, true);
  });

  it('commentaryHash is stable and treats a missing note as empty', () => {
    assert.equal(svc.commentaryHash('Hello'), svc.commentaryHash('Hello'));
    assert.notEqual(svc.commentaryHash('Hello'), svc.commentaryHash('Hello!'));
    assert.equal(svc.commentaryHash(undefined), svc.commentaryHash(''));
  });

  it('emailsEnabled follows the system kill switch', () => {
    const real = systemSettingsService.getSettings;
    try {
      systemSettingsService.getSettings = () => ({ emailNotificationsEnabled: false });
      assert.equal(svc.emailsEnabled(), false);
      systemSettingsService.getSettings = () => ({ emailNotificationsEnabled: true });
      assert.equal(svc.emailsEnabled(), true);
    } finally {
      systemSettingsService.getSettings = real;
    }
  });

  it('review deep links: the design editor at ?period=&review=1, else the Reports home', () => {
    assert.equal(
      svc.reviewUrl('https://a.example', { workspaceNumber: 123456, designId: 'd1', period: '2026-11' }),
      'https://a.example/workspace/123456/performance-cards/d1?period=2026-11&review=1'
    );
    assert.equal(
      svc.reviewUrl('https://a.example', { workspaceNumber: 123456, designId: null, period: '2026-11' }),
      'https://a.example/workspace/123456/performance-cards?period=2026-11&review=1'
    );
  });
});

describe('digest copy', () => {
  const now = new Date('2026-12-03T13:20:00Z');
  const row = (kind, extra = {}) => ({
    kind,
    workspaceName: 'Acme',
    workspaceNumber: 111111,
    designId: null,
    period: '2026-11',
    sendAt: new Date('2026-12-04T13:00:00Z'),
    ...extra,
  });
  const build = (rows) => svc.buildDigest(rows, { now, baseUrl: 'https://a.example', primaryColor: '#123456' });

  it('review: singular and plural headlines', () => {
    assert.equal(build([row('review')]).headline, '1 client report is ready to review');
    assert.equal(build([row('review'), row('review')]).headline, '2 client reports are ready to review');
  });

  it('heads-up the day before: "Sends tomorrow. Pause if needed."', () => {
    const d = build([row('heads_up')]);
    assert.equal(d.headline, '1 client report sends tomorrow');
    assert.equal(d.intro, 'Sends tomorrow. Pause if needed.');
  });

  it('reminder, changed and mixed headlines', () => {
    assert.equal(build([row('reminder')]).headline, '1 client report still needs approval');
    assert.equal(build([row('changed'), row('changed')]).headline, '2 client reports changed after approval');
    assert.equal(build([row('review'), row('reminder')]).headline, '2 client reports need a look');
  });

  it('a link turned off before the email went out: "needs approval again" with its own row label', () => {
    const late = { sendAt: new Date(now.getTime() - 60 * 60 * 1000) };
    const one = build([row('link_revoked', late)]);
    assert.equal(one.headline, '1 client report needs approval again');
    assert.equal(one.intro, 'The report link was turned off before the email went out. Approve again to send it with a new link.');
    assert.ok(one.rowsHtml.includes('Link turned off'));
    assert.ok(one.rowsHtml.includes('November 2026 report. Sends after you approve.'));
    assert.equal(build([row('link_revoked', late), row('link_revoked', late)]).headline, '2 client reports need approval again');
    assert.equal(build([row('link_revoked', late), row('review')]).headline, '2 client reports need a look', 'mixed keeps the general headline');
    for (const text of [one.headline, one.intro, one.rowsHtml]) assert.doesNotMatch(text, /[–—]/);
  });

  it('escapes the client name, links each row, uses the brand color, and has no dashes', () => {
    const d = build([row('review', { workspaceName: '<b>Smith & Co</b>', designId: 'abc' })]);
    assert.ok(d.rowsHtml.includes('&lt;b&gt;Smith &amp; Co&lt;/b&gt;'));
    assert.ok(!d.rowsHtml.includes('<b>Smith'));
    assert.ok(d.rowsHtml.includes('performance-cards/abc?period=2026-11&amp;review=1'));
    assert.ok(d.rowsHtml.includes('color:#123456'));
    assert.ok(d.rowsHtml.includes('November 2026 report. Sends Dec 4.'));
    assert.equal(d.reviewUrl, 'https://a.example/workspace/111111/performance-cards/abc?period=2026-11&review=1');
    for (const text of [d.headline, d.intro, d.rowsHtml]) {
      assert.doesNotMatch(text, /[–—]/, 'no en or em dash');
    }
    // Every text cell names the font (Outlook does not inherit it).
    for (const td of d.rowsHtml.match(/<td[^>]*>/g)) assert.match(td, /font-family:/);
  });

  it('a month past its send time that still needs approval says "Sends after you approve."', () => {
    const late = svc.buildDigest([row('changed', { sendAt: new Date(now.getTime() - 60 * 60 * 1000) })], { now, baseUrl: 'https://a.example' });
    assert.ok(late.rowsHtml.includes('November 2026 report. Sends after you approve.'));
    assert.ok(!late.rowsHtml.includes('Sends Dec'));
  });

  it('an invalid brand color falls back to the platform blue', () => {
    const d = svc.buildDigest([row('review')], { now, baseUrl: 'https://a.example', primaryColor: 'red;x' });
    assert.ok(d.rowsHtml.includes('color:#2B5BE8'));
  });
});

describe('the client email', () => {
  const realSendEmail = emailService.sendEmail;
  const realFindOne = TriggerableEmailTemplate.findOne;
  const realFOU = TriggerableEmailTemplate.findOneAndUpdate;
  const realBrand = brandService.getBrandForOrg;
  const realFlag = flagService.isFlagLive;
  let sent;
  beforeEach(() => {
    sent = [];
    emailService.sendEmail = async (o) => {
      sent.push(o);
      return { messageId: 'mid-1' };
    };
    TriggerableEmailTemplate.findOne = () => ({ lean: async () => null });
    TriggerableEmailTemplate.findOneAndUpdate = async () => null;
    brandService.getBrandForOrg = async () => ({ brand: { productName: 'Agency', primaryColor: '#123456' } });
    flagService.isFlagLive = async () => false;
  });
  afterEach(() => {
    emailService.sendEmail = realSendEmail;
    TriggerableEmailTemplate.findOne = realFindOne;
    TriggerableEmailTemplate.findOneAndUpdate = realFOU;
    brandService.getBrandForOrg = realBrand;
    flagService.isFlagLive = realFlag;
  });
  const ws = { _id: WS, name: 'Client <A>', workspaceNumber: 222222 };
  const base = {
    workspace: ws,
    orgId: 'org1',
    period: '2026-11',
    reportName: 'Smith & Co',
    reportUrl: 'https://agency.example/r/tok',
    baseUrl: 'https://agency.example',
  };

  it('a contact gets the unsubscribe link and the one-click headers', async () => {
    const info = await svc.sendReportEmail({ ...base, to: 'c@client.co', kind: 'contact' });
    assert.equal(info.messageId, 'mid-1');
    const [o] = sent;
    assert.equal(o.to, 'c@client.co');
    assert.equal(o.subject, 'Smith & Co: your November 2026 report', 'subject decoded, not &amp;');
    assert.ok(o.html.includes('Smith &amp; Co'), 'body escaped');
    assert.ok(o.html.includes('https://agency.example/r/tok'));
    const token = svc.signUnsubscribeToken(WS, 'c@client.co');
    assert.ok(o.html.includes(`https://agency.example/report-email/unsubscribe/${token}`), 'visible footer link');
    assert.deepEqual(o.headers, {
      'List-Unsubscribe': `<https://agency.example/api/public/report-email/unsubscribe/${token}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    assert.doesNotMatch(o.html, /\{\{\w+\}\}/, 'no placeholder left');
  });

  it('a client member gets their own token too', async () => {
    await svc.sendReportEmail({ ...base, to: 'm@client.co', kind: 'member' });
    assert.ok(sent[0].headers['List-Unsubscribe'].includes(svc.signUnsubscribeToken(WS, 'm@client.co')));
  });

  it('the owner copy has no unsubscribe header; its footer link opens the Reports home', async () => {
    await svc.sendReportEmail({ ...base, to: 'owner@agency.co', kind: 'owner' });
    const [o] = sent;
    assert.equal(o.headers, undefined);
    assert.ok(o.html.includes('href="https://agency.example/workspace/222222/performance-cards"'));
    assert.ok(!o.html.includes('/report-email/unsubscribe/'));
  });

  // An override saved before v2 (or a tenant's own edit) without {{unsubscribeUrl}}.
  const legacyHtml =
    '<html><body><div><p>The {{period}} report for {{workspaceName}}.</p><a href="{{reportUrl}}">View Report</a>' +
    '<p>You are receiving this because you are part of this workspace on {{brandName}}.</p></div></body></html>';
  const overrides = ({ global = null, tenant = null }) => {
    TriggerableEmailTemplate.findOne = (q) => ({ lean: async () => (q.$or ? global : q.organizationId ? tenant : null) });
  };
  const count = (html, needle) => html.split(needle).length - 1;

  it('a platform override without {{unsubscribeUrl}}: a contact still gets the unsubscribe footer, before </body>', async () => {
    overrides({ global: { defaultSubject: 'Your {{period}} report', defaultHtml: legacyHtml } });
    await svc.sendReportEmail({ ...base, to: 'c@client.co', kind: 'contact' });
    const [o] = sent;
    const token = svc.signUnsubscribeToken(WS, 'c@client.co');
    assert.ok(o.html.includes(`href="https://agency.example/report-email/unsubscribe/${token}"`), 'visible unsubscribe link');
    assert.equal(count(o.html, '/report-email/unsubscribe/'), 1);
    assert.match(o.html, /This link works for 90 days\. Sent by Agency\. <a [^>]*>Unsubscribe<\/a><\/p><\/body><\/html>$/, 'default footer copy, inside the body');
    assert.ok(o.html.includes('View Report'), 'the override itself still renders');
    assert.ok(o.headers['List-Unsubscribe'].includes(token), 'headers as before');
  });

  it("a tenant override without it: a client login gets the footer too, the agency's name escaped", async () => {
    flagService.isFlagLive = async () => true;
    brandService.getBrandForOrg = async () => ({ brand: { productName: 'Smith <&> Co' }, entitled: true });
    overrides({ tenant: { defaultSubject: '{{workspaceName}}', defaultHtml: '<p>Hi from {{brandName}}. <a href="{{reportUrl}}">Open</a></p>' } });
    await svc.sendReportEmail({ ...base, to: 'm@client.co', kind: 'member' });
    const [o] = sent;
    assert.ok(o.html.startsWith('<p>Hi from Smith &lt;&amp;&gt; Co.'), 'the tenant override was used');
    const token = svc.signUnsubscribeToken(WS, 'm@client.co');
    assert.ok(o.html.endsWith(`Sent by Smith &lt;&amp;&gt; Co. <a href="https://agency.example/report-email/unsubscribe/${token}" style="color:#6B7280;text-decoration:underline;">Unsubscribe</a></p>`), 'appended when there is no </body>');
    assert.doesNotMatch(o.html, /<&>/);
  });

  it('the owner copy never gets an unsubscribe footer; a template that kept the link gets no second one', async () => {
    overrides({ global: { defaultSubject: 'Your {{period}} report', defaultHtml: legacyHtml } });
    await svc.sendReportEmail({ ...base, to: 'owner@agency.co', kind: 'owner' });
    assert.ok(!/unsubscribe/i.test(sent[0].html), 'owner copy unchanged');

    overrides({ global: { defaultSubject: 'Your {{period}} report', defaultHtml: '<p><a href="{{reportUrl}}">Open</a> <a href="{{unsubscribeUrl}}">Stop these</a></p>' } });
    await svc.sendReportEmail({ ...base, to: 'c@client.co', kind: 'contact' });
    assert.equal(count(sent[1].html, '/report-email/unsubscribe/'), 1);
    assert.ok(!sent[1].html.includes('This link works'), 'no footer added');

    overrides({});
    await svc.sendReportEmail({ ...base, to: 'c@client.co', kind: 'contact' });
    assert.equal(count(sent[2].html, '>Unsubscribe</a>'), 1, 'the default keeps its own footer only');
  });

  it('withUnsubscribeFooter escapes the link and finds </BODY> in any case', () => {
    const html = svc.withUnsubscribeFooter('<HTML><BODY><p>x</p></BODY></HTML>', 'https://a.example/u/"x"&y', null);
    assert.ok(html.includes('href="https://a.example/u/&quot;x&quot;&amp;y"'));
    assert.ok(html.includes('This link works for 90 days. <a'), 'no "Sent by" without a brand');
    assert.ok(html.endsWith('Unsubscribe</a></p></BODY></HTML>'));
  });

  it('a template that cannot load throws template_unavailable and sends nothing', async () => {
    const real = emailPortalController.applyCustomTemplate;
    emailPortalController.applyCustomTemplate = async () => {};
    try {
      await assert.rejects(svc.sendReportEmail({ ...base, to: 'c@client.co', kind: 'contact' }), (e) => e.code === 'template_unavailable');
      assert.equal(sent.length, 0);
    } finally {
      emailPortalController.applyCustomTemplate = real;
    }
  });
});

describe('sendEmail headers (fake transport)', () => {
  beforeEach(() => {
    sentMail.length = 0;
  });

  it('without headers: exactly the tracking header, as before', async () => {
    await emailService.sendEmail({ to: 'a@b.co', subject: 's', html: '<p>hi there friend</p>' });
    assert.deepEqual(sentMail[0].headers, { 'X-Mailin-track': '0' });
  });

  it('merges extra headers, strips CR/LF, drops bad names and non-strings, never overrides tracking', async () => {
    await emailService.sendEmail({
      to: 'a@b.co',
      subject: 's',
      html: '<p>hi</p>',
      headers: {
        'List-Unsubscribe': '<https://x/u>\r\nBcc: evil@x.co',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        'X-Mailin-track': '1',
        'Bad Name': 'x',
        'X-Number': 5,
      },
    });
    assert.deepEqual(sentMail[0].headers, {
      'List-Unsubscribe': '<https://x/u> Bcc: evil@x.co',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'X-Mailin-track': '0',
    });
  });
});

describe('templates', () => {
  it('monthly_report: {{unsubscribeUrl}} in the footer, new copy, declared variables', () => {
    const tpl = emailPortalController.ORIGINAL_DEFAULT_TEMPLATES.monthly_report;
    assert.match(tpl.html, /<a href="\{\{unsubscribeUrl\}\}"[^>]*>Unsubscribe<\/a>/);
    assert.equal(tpl.subject, '{{workspaceName}}: your {{period}} report');
    assert.doesNotMatch(tpl.html, /part of this workspace/, 'old member-only copy is gone');
    const trigger = emailPortalController.SYSTEM_TRIGGERS.find((t) => t.id === 'monthly_report');
    assert.ok(trigger.variables.includes('unsubscribeUrl'));
    assert.doesNotMatch(trigger.description, /1st of each month/);
  });

  it('report_review_ready exists in both registries with a CTA and no GET action link', () => {
    const tpl = emailPortalController.ORIGINAL_DEFAULT_TEMPLATES.report_review_ready;
    assert.ok(tpl);
    assert.ok(emailPortalController.SYSTEM_TRIGGERS.find((t) => t.id === 'report_review_ready'));
    assert.match(tpl.html, /\{\{reportRows\}\}/);
    assert.match(tpl.html, />Review reports</);
    assert.doesNotMatch(tpl.html, /approve\?|pause\?/i);
  });

  it('rendered copy has no en or em dashes', () => {
    for (const id of ['monthly_report', 'report_review_ready']) {
      const tpl = emailPortalController.ORIGINAL_DEFAULT_TEMPLATES[id];
      assert.doesNotMatch(tpl.subject + tpl.html, /[–—]|&mdash;|&ndash;/, id);
    }
  });

  it('DEFAULTS_REVISED_AT was bumped for the new monthly_report footer', () => {
    assert.ok(emailPortalController.DEFAULTS_REVISED_AT >= new Date('2026-12-10T00:00:00.000Z'));
  });
});
