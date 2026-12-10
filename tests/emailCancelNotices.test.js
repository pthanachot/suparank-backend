/**
 * BE-EML integration round, BIL-19: the cancel emails.
 *   - subscription_cancel_scheduled (new): sent by cancelSubscription when
 *     the owner schedules the cancel. Platform billing mail (D14): the org is
 *     dropped, so it is platform-branded and sent from the platform sender.
 *   - subscription_canceled (rewritten): sent when the plan has ENDED. It no
 *     longer says "access continues until", which was wrong at that moment.
 * No SMTP, no database: the template model, brand and flag services are faked.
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

const ORG = '507f191e810c19729de860ea';
const originals = {
  findOne: TriggerableEmailTemplate.findOne,
  findOneAndUpdate: TriggerableEmailTemplate.findOneAndUpdate,
  getBrandForOrg: brandService.getBrandForOrg,
  getPlatformBrand: brandService.getPlatformBrand,
  isFlagLive: flagService.isFlagLive,
};
let brandCalls;

beforeEach(() => {
  process.env.FRONTEND_URL = 'https://app.suparank.ai';
  brandCalls = 0;
  TriggerableEmailTemplate.findOne = () => ({ lean: async () => null });
  TriggerableEmailTemplate.findOneAndUpdate = async () => null;
  flagService.isFlagLive = async () => true;
  brandService.getBrandForOrg = async () => {
    brandCalls += 1;
    return { entitled: true, brand: { isCustom: true, productName: 'Acme', supportEmail: 'help@acme.io' } };
  };
  brandService.getPlatformBrand = async () => ({ productName: 'SupaRank', supportEmail: 'support@suparank.ai', isCustom: false });
});

afterEach(() => {
  Object.assign(TriggerableEmailTemplate, { findOne: originals.findOne, findOneAndUpdate: originals.findOneAndUpdate });
  brandService.getBrandForOrg = originals.getBrandForOrg;
  brandService.getPlatformBrand = originals.getPlatformBrand;
  flagService.isFlagLive = originals.isFlagLive;
});

// Tags, CSS and HTML entities (the shell's preheader padding) removed.
const visibleText = (html) =>
  html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#?\w+;/g, ' ');

describe('subscription_cancel_scheduled (BIL-19)', () => {
  it('is a registered platform billing trigger with a default template and billingUrl required', () => {
    const def = portal.SYSTEM_TRIGGERS.find((t) => t.id === 'subscription_cancel_scheduled');
    assert.ok(def);
    assert.equal(def.category, 'billing');
    assert.ok(portal.ORIGINAL_DEFAULT_TEMPLATES.subscription_cancel_scheduled);
    assert.ok(portal.PLATFORM_BILLING_TRIGGERS.has('subscription_cancel_scheduled'));
    assert.deepEqual(portal.REQUIRED_PLACEHOLDERS.subscription_cancel_scheduled, ['billingUrl']);
    assert.ok(!portal.isTenantTemplateTrigger('subscription_cancel_scheduled'), 'never tenant-editable');
  });

  it('renders platform-branded even when an org is passed, with the date, the link and the kept-content line', async () => {
    const o = {
      to: 'owner@agency.co',
      orgId: ORG,
      data: { userName: 'Ann', planName: 'Agency', endDate: 'January 4, 2027', billingUrl: 'https://app.suparank.ai/settings/billing' },
    };
    await portal.applyCustomTemplate('subscription_cancel_scheduled', o, ORG);
    assert.equal(o.orgId, undefined, 'platform sender (D14)');
    assert.equal(o.brandStrict, undefined);
    assert.equal(brandCalls, 0, 'the org brand is never read');
    assert.equal(o.subject, 'Your Agency plan ends on January 4, 2027');
    assert.ok(o.html.includes('href="https://app.suparank.ai/settings/billing"'));
    const text = visibleText(o.html);
    assert.match(text, /It stays active until\s+January 4, 2027/);
    assert.match(text, /Your content is kept\. Upgrade again to unlock it\./);
    assert.ok(!/Acme/.test(o.html), 'no agency brand on SupaRank billing mail');
    assert.ok(!/\{\{\w+\}\}/.test(o.html + o.subject), 'every placeholder filled');
  });
});

describe('subscription_canceled rewrite (BIL-19)', () => {
  it('says the plan has ended, never that access continues', async () => {
    const o = { to: 'owner@agency.co', data: { userName: 'Ann', planName: 'Agency', endDate: 'January 4, 2027' } };
    await portal.applyCustomTemplate('subscription_canceled', o, null);
    assert.equal(o.subject, 'Your Agency plan has ended');
    const text = visibleText(o.html);
    assert.ok(!/access continues/i.test(text));
    assert.match(text, /Your organization is now on the Free plan\./);
    assert.match(text, /Your content is kept\./);
    const def = portal.SYSTEM_TRIGGERS.find((t) => t.id === 'subscription_canceled');
    assert.ok(!/continues/i.test(def.preheader));
  });

  it('copy rules: no em dashes and no semicolons in either cancel email', () => {
    for (const id of ['subscription_cancel_scheduled', 'subscription_canceled']) {
      const tpl = portal.ORIGINAL_DEFAULT_TEMPLATES[id];
      const def = portal.SYSTEM_TRIGGERS.find((t) => t.id === id);
      const text = `${tpl.subject} ${visibleText(tpl.html)} ${def.preheader}`;
      assert.ok(!text.includes('—'), `${id}: em dash`);
      assert.ok(!text.includes(';'), `${id}: semicolon`);
    }
  });
});
