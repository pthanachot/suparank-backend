/**
 * BE-EML: sendEmail's org-aware headers, with nodemailer faked (require.cache)
 * so nothing leaves the machine.
 *   - EML-1/BRD-7: the tenant From is an address object on both rungs. A
 *     name with a comma, angle brackets, or a stored "X <a@b> (" payload can
 *     never change the sender address or the SMTP envelope.
 *   - D15: Reply-To = the org's custom-brand support email, never the
 *     platform support address, never over a caller's replyTo.
 *   - EML-6: a 5xx at MAIL FROM with a tenant sender is retried once from the
 *     platform sender; nothing else is retried.
 *   - EML-12: the whiteLabel kill switch stops the tenant From too.
 *   - C1: the code-email fallbacks take { orgId } and name the org's brand.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');

process.env.EMAIL_HOST = 'smtp.main.test';
delete process.env.SUPPORT_SMTP_HOST;
delete process.env.EMAIL_FROM;

const MailComposer = require('nodemailer/lib/mail-composer');

const sent = [];
let failPlan = []; // errors to throw on successive sendMail calls
const nmPath = require.resolve('nodemailer');
require.cache[nmPath] = {
  id: nmPath,
  filename: nmPath,
  loaded: true,
  exports: {
    createTransport: () => ({
      verify: async () => true,
      sendMail: async (opts) => {
        sent.push(opts);
        const err = failPlan.shift();
        if (err) throw err;
        return { messageId: '<x@test>' };
      },
    }),
  },
};

const emailService = require(path.join(SRC, 'utils/emailService.js'));
const identityService = require(path.join(SRC, 'services/emailIdentityService.js'));
const brandService = require(path.join(SRC, 'services/brandService.js'));
const flagService = require(path.join(SRC, 'services/flagService.js'));

const originals = {
  getBrandForOrg: brandService.getBrandForOrg,
  getPlatformBrand: brandService.getPlatformBrand,
  isFlagLive: flagService.isFlagLive,
};

let flags;
let brandResult;

beforeEach(() => {
  sent.length = 0;
  failPlan = [];
  flags = { whiteLabel: true, whiteLabelEmail: true };
  brandResult = {
    entitled: true,
    config: { productName: 'Acme' },
    brand: { isCustom: true, productName: 'Acme', supportEmail: 'help@acme.io' },
  };
  flagService.isFlagLive = async (key) => Boolean(flags[key]);
  brandService.getBrandForOrg = async () => brandResult;
  brandService.getPlatformBrand = async () => ({ productName: 'SupaRank', supportEmail: 'support@suparank.ai' });
});

afterEach(() => {
  brandService.getBrandForOrg = originals.getBrandForOrg;
  brandService.getPlatformBrand = originals.getPlatformBrand;
  flagService.isFlagLive = originals.isFlagLive;
});

async function compiled(opts) {
  const mail = new MailComposer({ from: opts.from, to: opts.to, replyTo: opts.replyTo, subject: 's', text: 't' }).compile();
  const raw = (await mail.build()).toString();
  return {
    envelope: mail.getEnvelope(),
    from: /^From: (.*)$/m.exec(raw)?.[1]?.trim(),
    replyTo: /^Reply-To: (.*)$/m.exec(raw)?.[1]?.trim() || null,
  };
}

const ORG = '507f191e810c19729de860ea';

describe('tenant From header (EML-1/BRD-7)', () => {
  it('rung 1: a comma in the name stays one address and the envelope is the verified domain', async () => {
    brandResult.config = {
      productName: 'Smith, Jones & Co',
      emailDomain: { domain: 'mail.acme.com', status: 'verified' },
    };
    await emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG });
    assert.deepEqual(sent[0].from, { name: 'Smith, Jones & Co', address: 'no-reply@mail.acme.com' });
    const c = await compiled(sent[0]);
    assert.equal(c.envelope.from, 'no-reply@mail.acme.com');
    assert.equal(c.from, '"Smith, Jones & Co" <no-reply@mail.acme.com>');
  });

  it('rung 1: angle brackets in the name cannot replace the sender address', async () => {
    brandResult.config = {
      emailFromName: 'Acme <Reports>',
      emailDomain: { domain: 'mail.acme.com', status: 'verified' },
    };
    await emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG });
    const c = await compiled(sent[0]);
    assert.equal(c.envelope.from, 'no-reply@mail.acme.com');
    assert.equal(sent[0].from.address, 'no-reply@mail.acme.com');
    assert.doesNotMatch(sent[0].from.name, /[<>@]/);
  });

  it('rung 2: a stored spoofing payload stays a display name on the platform address', async () => {
    brandResult.config = { emailFromName: 'Acme Billing <no-reply@acme-agency.com> (' };
    await emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG });
    const c = await compiled(sent[0]);
    assert.equal(c.envelope.from, 'no-reply@suparank.ai');
    assert.equal(sent[0].from.address, 'no-reply@suparank.ai');
    assert.doesNotMatch(c.from, /acme-agency\.com>/);
    assert.doesNotMatch(sent[0].from.name, /[<>@]/);
  });

  it('a name that sanitizes to nothing becomes Notifications, never SupaRank', async () => {
    brandResult.config = { emailFromName: '<<@>>', emailDomain: { domain: 'mail.acme.com', status: 'verified' } };
    await emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG });
    assert.deepEqual(sent[0].from, { name: 'Notifications', address: 'no-reply@mail.acme.com' });
  });

  it('no org: the EMAIL_FROM string is unchanged', async () => {
    await emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>' });
    assert.equal(sent[0].from, 'SupaRank <no-reply@suparank.ai>');
    assert.equal(sent[0].replyTo, undefined);
  });
});

describe('EML-12 kill switch', () => {
  it('whiteLabel off: no tenant From even with whiteLabelEmail live', async () => {
    flags.whiteLabel = false;
    brandResult.config = { productName: 'Acme', emailDomain: { domain: 'mail.acme.com', status: 'verified' } };
    assert.equal(await identityService.resolveSenderIdentity(ORG), null);
    await emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG });
    assert.equal(sent[0].from, 'SupaRank <no-reply@suparank.ai>');
    assert.equal(sent[0].replyTo, undefined, 'no tenant Reply-To once the brand is killed');
  });

  it('whiteLabelEmail off: platform From, but the brand Reply-To still applies (D15)', async () => {
    flags.whiteLabelEmail = false;
    await emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG });
    assert.equal(sent[0].from, 'SupaRank <no-reply@suparank.ai>');
    assert.equal(sent[0].replyTo, 'help@acme.io');
  });
});

describe('Reply-To (D15)', () => {
  it('uses the custom brand support email', async () => {
    await emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG });
    const c = await compiled(sent[0]);
    assert.equal(c.replyTo, 'help@acme.io');
  });

  it('never the platform support address when the custom brand has none', async () => {
    brandResult.brand = { isCustom: true, productName: 'Acme', supportEmail: '' };
    await emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG });
    assert.equal(sent[0].replyTo, undefined);
  });

  it('not for a non-entitled org (platform brand)', async () => {
    brandResult = { entitled: false, config: null, brand: { isCustom: false, supportEmail: 'support@suparank.ai' } };
    await emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG });
    assert.equal(sent[0].replyTo, undefined);
  });

  it('refuses a support value that is not one address', async () => {
    brandResult.brand = { isCustom: true, productName: 'Acme', supportEmail: 'a,b@x.co' };
    await emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG });
    assert.equal(sent[0].replyTo, undefined);
  });

  it("a caller's replyTo wins", async () => {
    await emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG, replyTo: 'me@x.co' });
    assert.equal(sent[0].replyTo, 'me@x.co');
  });
});

describe('platform-sender fallback (EML-6)', () => {
  const verifiedBrand = () => {
    brandResult.config = { productName: 'Acme', emailDomain: { domain: 'mail.acme.com', status: 'verified' } };
  };

  it('retries once from the platform address on a 5xx at MAIL FROM, keeping the tenant name (R4-6)', async () => {
    verifiedBrand();
    const err = Object.assign(new Error('Sender not allowed'), { responseCode: 550, command: 'MAIL FROM' });
    failPlan = [err];
    // Invite-style call: no fromName from the caller.
    const info = await emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG });
    assert.equal(info.messageId, '<x@test>');
    assert.equal(sent.length, 2);
    assert.equal(sent[0].from.address, 'no-reply@mail.acme.com');
    // Rung 2: the agency name on the platform's verified address, never
    // "SupaRank <no-reply@suparank.ai>" on mail to the agency's client.
    assert.deepEqual(sent[1].from, { name: 'Acme', address: 'no-reply@suparank.ai' });
    const c = await compiled(sent[1]);
    assert.equal(c.envelope.from, 'no-reply@suparank.ai');
    assert.doesNotMatch(c.from, /SupaRank/);
  });

  it('the retry keeps a sanitized tenant name, never the raw stored value (R4-6)', async () => {
    brandResult.config = {
      emailFromName: 'Acme <Reports>',
      emailDomain: { domain: 'mail.acme.com', status: 'verified' },
    };
    failPlan = [Object.assign(new Error('Sender not allowed'), { responseCode: 550, command: 'MAIL FROM' })];
    await emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG });
    assert.equal(sent.length, 2);
    assert.equal(sent[1].from.address, 'no-reply@suparank.ai');
    assert.equal(sent[1].from.name, sent[0].from.name);
    assert.doesNotMatch(sent[1].from.name, /[<>@]/);
  });

  it('never retries a timeout or an error at DATA', async () => {
    verifiedBrand();
    failPlan = [Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })];
    await assert.rejects(emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG }));
    assert.equal(sent.length, 1);
    sent.length = 0;
    failPlan = [Object.assign(new Error('rejected'), { responseCode: 554, command: 'DATA' })];
    await assert.rejects(emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>', orgId: ORG }));
    assert.equal(sent.length, 1);
  });

  it('a platform-sender failure is not retried', async () => {
    failPlan = [Object.assign(new Error('no'), { responseCode: 550, command: 'MAIL FROM' })];
    await assert.rejects(emailService.sendEmail({ to: 'c@client.co', subject: 's', html: '<p>x</p>' }));
    assert.equal(sent.length, 1);
  });
});

describe('code email fallbacks (C1)', () => {
  it('name the org brand and send through the org', async () => {
    brandResult.brand = { isCustom: true, productName: 'Acme Insights', supportEmail: '' };
    await emailService.sendVerificationCodeEmail('c@client.co', '123456', { orgId: ORG, baseUrl: 'https://app.acme.com' });
    assert.equal(sent[0].subject, 'Your Acme Insights verification code');
    await emailService.sendPasswordResetCodeEmail('c@client.co', '123456', { orgId: ORG });
    assert.equal(sent[1].subject, 'Reset your Acme Insights password');
    // Sent through the org: its sender identity (rung 2) applies.
    assert.deepEqual(sent[1].from, { name: 'Acme', address: 'no-reply@suparank.ai' });
  });

  it('without an org: the platform brand name', async () => {
    await emailService.sendPasswordResetCodeEmail('c@client.co', '123456');
    assert.equal(sent[0].subject, 'Reset your SupaRank password');
  });

  it('a brand lookup failure still sends', async () => {
    brandService.getBrandForOrg = async () => {
      throw new Error('down');
    };
    await emailService.sendVerificationCodeEmail('c@client.co', '1', { orgId: ORG });
    assert.equal(sent[0].subject, 'Your SupaRank verification code');
  });
});

describe('sanitizeDisplayName / isSenderRejection', () => {
  it('drops control characters, angle brackets and @', () => {
    assert.equal(identityService.sanitizeDisplayName('A\r\nB <x@y.z>'), 'A B x y.z');
    assert.equal(identityService.sanitizeDisplayName('Smith, Jones & Co'), 'Smith, Jones & Co');
  });

  it('only MAIL FROM 5xx counts as a sender rejection', () => {
    assert.equal(identityService.isSenderRejection({ responseCode: 550, command: 'MAIL FROM' }), true);
    assert.equal(identityService.isSenderRejection({ responseCode: 450, command: 'MAIL FROM' }), false);
    assert.equal(identityService.isSenderRejection({ responseCode: 550, command: 'RCPT TO' }), false);
    assert.equal(identityService.isSenderRejection({ code: 'ETIMEDOUT' }), false);
  });
});
