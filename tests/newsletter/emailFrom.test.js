/**
 * utils/emailService.js sendEmail header building, with nodemailer's
 * transports faked (require.cache) so nothing leaves the machine:
 *   - L2: a fromName/fromEmail produces a nodemailer address object, so a
 *     display name like "SupaRank, Inc." stays ONE address; callers that pass
 *     neither keep the EMAIL_FROM string exactly as before;
 *   - L6: the support transport is chosen on the EXACT parsed address, so
 *     "support@suparank.ai.example.com" (a public signup) cannot reach it;
 *   - newsletter settings refuse addresses that could add a recipient.
 */
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SRC = path.join(__dirname, '..', '..', 'src');

process.env.EMAIL_HOST = 'smtp.main.test';
process.env.SUPPORT_SMTP_HOST = 'smtp.support.test';
process.env.SUPPORT_SMTP_USER = 'support-relay@suparank.ai';
delete process.env.EMAIL_FROM;

// Real composer (not faked) to check the header nodemailer would write.
const MailComposer = require('nodemailer/lib/mail-composer');
const addressparser = require('nodemailer/lib/addressparser');

const sentVia = [];
const nmPath = require.resolve('nodemailer');
require.cache[nmPath] = {
  id: nmPath,
  filename: nmPath,
  loaded: true,
  exports: {
    createTransport: (cfg) => ({
      verify: async () => true,
      sendMail: async (opts) => {
        sentVia.push({ host: cfg.host, opts });
        return { messageId: '<x@test>' };
      },
    }),
  },
};

const emailService = require(path.join(SRC, 'utils/emailService.js'));

async function fromHeader(from) {
  const raw = await new MailComposer({ from, to: 'a@b.co', subject: 's', text: 't' }).compile().build();
  return /^From: (.*)$/m.exec(raw.toString())[1].trim();
}

beforeEach(() => {
  sentVia.length = 0;
  delete process.env.EMAIL_FROM;
});

describe('sendEmail From header', () => {
  it('no fromName / fromEmail: the EMAIL_FROM string, unchanged', async () => {
    await emailService.sendEmail({ to: 'a@b.co', subject: 's', html: '<p>x</p>' });
    assert.equal(sentVia[0].opts.from, 'SupaRank <no-reply@suparank.ai>');
    process.env.EMAIL_FROM = 'Team <team@suparank.ai>';
    await emailService.sendEmail({ to: 'a@b.co', subject: 's', html: '<p>x</p>' });
    assert.equal(sentVia[1].opts.from, 'Team <team@suparank.ai>');
  });

  it('fromName with a comma stays one address (address object, quoted by nodemailer)', async () => {
    await emailService.sendEmail({ to: 'a@b.co', subject: 's', html: '<p>x</p>', fromName: 'SupaRank, Inc.', fromEmail: 'news@suparank.ai' });
    const from = sentVia[0].opts.from;
    assert.deepEqual(from, { name: 'SupaRank, Inc.', address: 'news@suparank.ai' });
    assert.equal(await fromHeader(from), '"SupaRank, Inc." <news@suparank.ai>');
  });

  it('quotes and angle brackets in the name cannot change the address', async () => {
    await emailService.sendEmail({ to: 'a@b.co', subject: 's', html: '<p>x</p>', fromName: 'Evil" <x@evil.co>', fromEmail: 'news@suparank.ai' });
    const header = await fromHeader(sentVia[0].opts.from);
    const parsed = addressparser(header);
    assert.equal(parsed.length, 1, `one address only: ${header}`);
    assert.equal(parsed[0].address, 'news@suparank.ai');
    assert.equal(parsed[0].name, 'Evil" <x@evil.co>');
    // The old string concatenation, for contrast: two addresses.
    assert.equal(addressparser('SupaRank, Inc. <news@suparank.ai>').length, 2);
  });

  it('fromName only / fromEmail only fill the rest from EMAIL_FROM', async () => {
    await emailService.sendEmail({ to: 'a@b.co', subject: 's', html: '<p>x</p>', fromName: 'News' });
    assert.deepEqual(sentVia[0].opts.from, { name: 'News', address: 'no-reply@suparank.ai' });
    await emailService.sendEmail({ to: 'a@b.co', subject: 's', html: '<p>x</p>', fromEmail: 'news@suparank.ai' });
    assert.deepEqual(sentVia[1].opts.from, { name: 'SupaRank', address: 'news@suparank.ai' });
  });

  it('replyTo is passed as one header line', async () => {
    await emailService.sendEmail({ to: 'a@b.co', subject: 's', html: '<p>x</p>', replyTo: 'hello@suparank.ai\r\nBcc: x@evil.co' });
    assert.ok(!/[\r\n]/.test(sentVia[0].opts.replyTo));
    await emailService.sendEmail({ to: 'a@b.co', subject: 's', html: '<p>x</p>', replyTo: 'hello@suparank.ai' });
    assert.equal(sentVia[1].opts.replyTo, 'hello@suparank.ai');
  });
});

describe('support transport (exact address)', () => {
  it('support@suparank.ai in any case uses the support relay', async () => {
    for (const to of ['support@suparank.ai', 'Support@SupaRank.ai']) {
      sentVia.length = 0;
      await emailService.sendEmail({ to, subject: 's', html: '<p>x</p>' });
      assert.equal(sentVia[0].host, 'smtp.support.test', to);
      assert.equal(sentVia[0].opts.from, 'SupaRank <support-relay@suparank.ai>');
    }
  });

  it('look-alike addresses use the main relay', async () => {
    for (const to of ['support@suparank.ai.example.com', 'xsupport@suparank.ai', 'support@suparank.ai.evil']) {
      sentVia.length = 0;
      await emailService.sendEmail({ to, subject: 's', html: '<p>x</p>', fromName: 'News', fromEmail: 'news@suparank.ai' });
      assert.equal(sentVia[0].host, 'smtp.main.test', to);
      assert.deepEqual(sentVia[0].opts.from, { name: 'News', address: 'news@suparank.ai' });
    }
  });

  it('anything but one bare address is refused before any relay (D14)', async () => {
    for (const to of [
      'SupaRank Support <support@suparank.ai>',
      ' support@suparank.ai ',
      'Name <support@suparank.ai.example.com>',
      'a@b.co, support@suparank.ai',
    ]) {
      sentVia.length = 0;
      await assert.rejects(emailService.sendEmail({ to, subject: 's', html: '<p>x</p>' }), (e) => e.code === 'INVALID_RECIPIENT', to);
      assert.equal(sentVia.length, 0, to);
    }
  });
});

describe('newsletter settings: sender addresses', () => {
  let settingsService;
  before(() => {
    settingsService = require(path.join(SRC, 'services/newsletter/settingsService.js'));
  });

  it('refuses , ; < > " spaces and a second @ in fromEmail / replyTo', async () => {
    const bad = [
      'a@b.co,c@d.co',
      'a@b.co;c@d.co',
      'Name <a@b.co>',
      '"a"@b.co',
      'a b@c.co',
      'a@b@c.co',
      'a@b.co>',
    ];
    for (const v of bad) {
      for (const key of ['fromEmail', 'replyTo']) {
        await assert.rejects(settingsService.updateSettings({ [key]: v }), (e) => e.status === 400 && /valid email/.test(e.message), `${key}=${v}`);
      }
    }
  });
});
