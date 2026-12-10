/**
 * BE-EML: applyCustomTemplate policy (D6, D7, D14, D26, EML-9, EML-11,
 * EML-12, EML-13, RBR-3). No SMTP, no database: the model, brand and flag
 * services are faked.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

require.cache[require.resolve('../src/utils/emailService')] = {
  exports: { sendEmail: async () => ({}), isSingleRecipient: () => true },
};

const portal = require('../src/controllers/emailPortalController');
const TriggerableEmailTemplate = require('../src/models/TriggerableEmailTemplate');
const brandService = require('../src/services/brandService');
const flagService = require('../src/services/flagService');

const { applyCustomTemplate, getTemplateForTrigger } = portal;
const ORG = '507f191e810c19729de860ea';

const originals = {
  findOne: TriggerableEmailTemplate.findOne,
  findOneAndUpdate: TriggerableEmailTemplate.findOneAndUpdate,
  isFlagLive: flagService.isFlagLive,
  getBrandForOrg: brandService.getBrandForOrg,
  getPlatformBrand: brandService.getPlatformBrand,
};

let rows;
let flags;
let brandResult;

beforeEach(() => {
  process.env.FRONTEND_URL = 'https://app.suparank.ai';
  delete process.env.APP_URL;
  rows = [];
  flags = { whiteLabel: true, whiteLabelEmail: true };
  brandResult = {
    entitled: true,
    config: { productName: 'Acme' },
    brand: {
      isCustom: true,
      productName: 'Acme',
      supportEmail: 'help@acme.io',
      logoIconUrl: 'https://cdn.acme.io/mark.png',
      logoUrl: '',
      primaryColor: '#0F9D58',
    },
  };
  TriggerableEmailTemplate.findOne = (filter) => ({
    lean: async () =>
      rows.find(
        (r) =>
          r.triggerId === filter.triggerId &&
          (filter.organizationId ? String(r.organizationId) === String(filter.organizationId) : r.organizationId == null)
      ) || null,
  });
  TriggerableEmailTemplate.findOneAndUpdate = async () => null;
  flagService.isFlagLive = async (key) => Boolean(flags[key]);
  brandService.getBrandForOrg = async () => brandResult;
  brandService.getPlatformBrand = async () => ({ productName: 'SupaRank', supportEmail: 'support@suparank.ai', isCustom: false });
});

afterEach(() => {
  Object.assign(TriggerableEmailTemplate, { findOne: originals.findOne, findOneAndUpdate: originals.findOneAndUpdate });
  flagService.isFlagLive = originals.isFlagLive;
  brandService.getBrandForOrg = originals.getBrandForOrg;
  brandService.getPlatformBrand = originals.getPlatformBrand;
});

const tenantRow = (triggerId, html, subject = 'Tenant {{orgName}}') => ({
  triggerId,
  organizationId: ORG,
  defaultSubject: subject,
  defaultHtml: html,
  updatedAt: new Date(),
});

const inviteOpts = (over = {}) => ({
  to: 'c@client.co',
  orgId: ORG,
  data: { inviterName: 'Sam', orgName: 'Acme', role: 'client', acceptUrl: 'https://x/accept', ...over },
});

describe('single-pass substitution (EML-13)', () => {
  it("keeps '$$' and '$&' in values", async () => {
    const opts = inviteOpts({ orgName: 'Ca$$h Flow $& Co' });
    await applyCustomTemplate('member_invite', opts, ORG);
    assert.match(opts.subject, /Ca\$\$h Flow \$& Co/);
    assert.match(opts.html, /Ca\$\$h Flow \$&amp; Co|Ca\$\$h Flow \$& Co/);
  });

  it("a '$`' value does not copy the template head", async () => {
    const opts = inviteOpts({ inviterName: 'x$`y' });
    await applyCustomTemplate('member_invite', opts, ORG);
    assert.equal((opts.html.match(/<!DOCTYPE/g) || []).length, 1);
    assert.match(opts.html, /x\$`y/);
  });

  it('a value cannot inject a placeholder for a later key', async () => {
    const opts = inviteOpts({ inviterName: '{{acceptUrl}}' });
    await applyCustomTemplate('member_invite', opts, ORG);
    assert.match(opts.html, /\{\{acceptUrl\}\} has invited you/);
  });

  it('{{constructor}} stays literal', () => {
    assert.equal(portal.fillPlaceholders('a {{constructor}} b', { x: 1 }), 'a {{constructor}} b');
  });
});

describe('tenant overrides only for client-facing triggers (D26, RBR-3)', () => {
  it('applies a member_invite override', async () => {
    rows = [tenantRow('member_invite', '<p>Join via <a href="{{acceptUrl}}">here</a></p>')];
    const opts = inviteOpts();
    await applyCustomTemplate('member_invite', opts, ORG);
    assert.equal(opts.subject, 'Tenant Acme');
    assert.match(opts.html, /href="https:\/\/x\/accept"/);
  });

  it('never applies a tenant password_reset (credential) override', async () => {
    rows = [tenantRow('password_reset', '<img src="https://evil.test/?c={{code}}">', 'Reset')];
    const opts = { to: 'c@client.co', data: { code: '123456', expiresIn: '15 minutes' } };
    await applyCustomTemplate('password_reset', opts, ORG);
    assert.doesNotMatch(opts.html, /evil\.test/);
    assert.equal(opts.subject, 'Acme: Reset your password', 'still carries the org brand');
  });

  it('falls back to the default when a tenant row lost its required link', async () => {
    rows = [tenantRow('member_invite', '<p>No link here</p>')];
    const opts = inviteOpts();
    await applyCustomTemplate('member_invite', opts, ORG);
    assert.match(opts.html, /Accept invitation/);
    assert.match(opts.html, /https:\/\/x\/accept/);
  });

  it('sanitizes tenant HTML at send time (rows saved before D26)', async () => {
    rows = [tenantRow('member_invite', '<p onclick="x()">Hi <a href="{{acceptUrl}}">go</a><script>alert(1)</script></p>')];
    const opts = inviteOpts();
    await applyCustomTemplate('member_invite', opts, ORG);
    assert.doesNotMatch(opts.html, /<script|onclick/);
    assert.match(opts.html, /href="https:\/\/x\/accept"/);
  });

  it('EML-12: the whiteLabel kill switch also stops tenant templates', async () => {
    flags.whiteLabel = false;
    rows = [tenantRow('member_invite', '<p><a href="{{acceptUrl}}">go</a></p>')];
    const tpl = await getTemplateForTrigger('member_invite', ORG);
    assert.notEqual(tpl.subject, 'Tenant {{orgName}}');
  });
});

describe('platform billing mail is platform-branded (D14)', () => {
  it('drops orgId and uses the platform brand', async () => {
    const opts = {
      to: 'owner@acme.io',
      orgId: ORG,
      data: { userName: 'Owner', planName: 'Agency', amount: '$299', nextBillingDate: 'Dec 1' },
    };
    await applyCustomTemplate('payment_confirmation', opts, ORG);
    assert.equal(Object.prototype.hasOwnProperty.call(opts, 'orgId'), false);
    assert.match(opts.html, />SupaRank<\/span>/);
    assert.doesNotMatch(opts.html, /Acme/);
  });

  it('applies to credits_low and topup_requested as well', () => {
    for (const id of ['payment_confirmation', 'subscription_canceled', 'payment_failed', 'credits_low', 'topup_requested']) {
      assert.ok(portal.PLATFORM_BILLING_TRIGGERS.has(id), id);
      assert.equal(portal.isTenantTemplateTrigger(id), false, id);
    }
  });
});

describe('neutral fallbacks for custom brands (D6, D7, EML-11)', () => {
  it('no logo: a text header with no image and no SupaRank mark', async () => {
    brandResult.brand = { ...brandResult.brand, logoIconUrl: '', logoUrl: '' };
    const opts = inviteOpts();
    await applyCustomTemplate('member_invite', opts, ORG);
    assert.doesNotMatch(opts.html, /suparank-mark\.png/);
    assert.doesNotMatch(opts.html, /<img/);
    assert.match(opts.html, />Acme<\/span>/);
  });

  it('an SVG logo is never put in an email', async () => {
    brandResult.brand = { ...brandResult.brand, logoIconUrl: 'https://cdn.acme.io/mark.svg', logoUrl: '' };
    const opts = inviteOpts();
    await applyCustomTemplate('member_invite', opts, ORG);
    assert.doesNotMatch(opts.html, /mark\.svg|suparank-mark/);
  });

  it('a PNG logo is used', async () => {
    const opts = inviteOpts();
    await applyCustomTemplate('member_invite', opts, ORG);
    assert.match(opts.html, /src="https:\/\/cdn\.acme\.io\/mark\.png"/);
  });

  it('no support email: the support line is removed, never support@suparank.ai', async () => {
    brandResult.brand = { ...brandResult.brand, supportEmail: '' };
    const opts = { to: 'c@client.co', data: { userName: 'Jo', loginUrl: 'https://x/login' } };
    await applyCustomTemplate('welcome', opts, ORG);
    assert.doesNotMatch(opts.html, /suparank\.ai/);
    assert.doesNotMatch(opts.html, /support team/);
    assert.match(opts.html, /Welcome to Acme!/);
  });

  it('the platform brand keeps the SupaRank mark and support address', async () => {
    const opts = { to: 'c@client.co', data: { userName: 'Jo', loginUrl: 'https://x/login' } };
    await applyCustomTemplate('welcome', opts, null);
    assert.match(opts.html, /suparank-mark\.png/);
    assert.match(opts.html, /support@suparank\.ai/);
  });
});

describe('account_notice (branded account and security mail)', () => {
  it('renders with the org brand and no SupaRank identity for a custom brand', async () => {
    brandResult.brand = { ...brandResult.brand, supportEmail: '' };
    rows = [tenantRow('account_notice', '<p>tenant copy</p>', 'tenant')];
    const opts = {
      to: 'c@client.co',
      data: { userName: 'Jo', headline: 'Your password was changed', message: 'We changed it.', note: 'If you did not do this, reset your password now.' },
    };
    await applyCustomTemplate('account_notice', opts, ORG);
    assert.equal(opts.subject, 'Acme: Your password was changed');
    assert.doesNotMatch(opts.html, /tenant copy/, 'never tenant-overridable');
    assert.doesNotMatch(opts.html, /SupaRank|suparank/);
    assert.doesNotMatch(opts.html, /Questions\?/);
    assert.match(opts.html, /If you did not do this/);
  });

  it('shows the brand support address when set', async () => {
    const opts = { to: 'c@client.co', data: { userName: 'Jo', headline: 'H', message: 'M', note: '' } };
    await applyCustomTemplate('account_notice', opts, ORG);
    assert.match(opts.html, /Questions\? Contact help@acme\.io\./);
  });
});

describe('policy tables', () => {
  it('every tenant trigger declares its required placeholders in its default', () => {
    for (const [id, policy] of Object.entries(portal.TENANT_TEMPLATE_TRIGGERS)) {
      const def = portal.ORIGINAL_DEFAULT_TEMPLATES[id];
      for (const key of policy.required) {
        assert.ok(def.html.includes(`{{${key}}}`), `${id} default lacks {{${key}}}`);
      }
      assert.deepEqual(portal.missingRequiredPlaceholders(id, def.html, def.subject), []);
    }
  });

  it('credential and internal triggers are not tenant-editable', () => {
    for (const id of ['verify_email', 'verify_email_link', 'password_reset', 'feedback_submitted', 'contact_submitted', 'report_review_ready']) {
      assert.equal(portal.isTenantTemplateTrigger(id), false, id);
    }
  });
});
