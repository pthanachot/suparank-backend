/**
 * BE-EML: tenant email template endpoints (D26, EML-8, EML-9, EML-14, EML-3).
 *   - only client-facing triggers are listed or editable;
 *   - required placeholders, sanitized HTML, unknown-placeholder warnings;
 *   - PUT returns the full list-shape row with overrideStale false;
 *   - preview renders with sample data and the org brand;
 *   - "Send test to me" goes only to the caller, is rate limited per org, and
 *     is refused while impersonating.
 * Model, access gate, brand/flag services and mail are faked.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const mails = [];
require.cache[require.resolve('../src/utils/emailService')] = {
  exports: {
    sendEmail: async (opts) => {
      mails.push(opts);
      return { messageId: '<x@test>' };
    },
    isSingleRecipient: (to) => typeof to === 'string' && /^[^\s@,;<>]+@[^\s@,;<>]+$/.test(to),
  },
};

const ORG = '507f191e810c19729de860ea';
let access;
require.cache[require.resolve('../src/controllers/orgMemberController')] = {
  exports: {
    resolveOrgWithAccess: async (req, res) => {
      if (!access) {
        res.status(403).json({ error: 'no' });
        return null;
      }
      return access;
    },
  },
};
require.cache[require.resolve('../src/services/auditService')] = { exports: { record: () => {} } };

const controller = require('../src/controllers/tenantEmailTemplateController');
const TriggerableEmailTemplate = require('../src/models/TriggerableEmailTemplate');
const brandService = require('../src/services/brandService');
const flagService = require('../src/services/flagService');
const domainService = require('../src/services/domainService');

const originals = {
  find: TriggerableEmailTemplate.find,
  findOne: TriggerableEmailTemplate.findOne,
  findOneAndUpdate: TriggerableEmailTemplate.findOneAndUpdate,
  deleteOne: TriggerableEmailTemplate.deleteOne,
  isWhiteLabelEntitled: brandService.isWhiteLabelEntitled,
  getBrandForOrg: brandService.getBrandForOrg,
  isFlagLive: flagService.isFlagLive,
  resolveBaseUrl: domainService.resolveBaseUrl,
};

let rows;
let saved;

function mockRes() {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b) => {
    res.body = b;
    return res;
  };
  res.set = (k, v) => {
    res.headers[k] = v;
    return res;
  };
  return res;
}

const req = (over = {}) => ({
  params: { orgId: ORG, ...(over.params || {}) },
  body: over.body,
  user: { userId: 'u1', email: 'owner@acme.io', name: 'Olive', ...(over.user || {}) },
  ip: '127.0.0.1',
});

beforeEach(() => {
  mails.length = 0;
  rows = [];
  saved = [];
  access = { org: { _id: ORG }, callerRole: 'owner', accessScope: 'all' };
  controller._resetTestSendLimits();
  TriggerableEmailTemplate.find = () => ({ lean: async () => rows });
  TriggerableEmailTemplate.findOne = (filter) => ({
    lean: async () =>
      rows.find(
        (r) =>
          r.triggerId === filter.triggerId &&
          (filter.organizationId ? String(r.organizationId) === String(filter.organizationId) : r.organizationId == null)
      ) || null,
  });
  TriggerableEmailTemplate.findOneAndUpdate = async (filter, update) => {
    saved.push({ filter, update });
    return { updatedAt: new Date() };
  };
  TriggerableEmailTemplate.deleteOne = async () => ({ deletedCount: 1 });
  brandService.isWhiteLabelEntitled = async () => true;
  brandService.getBrandForOrg = async () => ({
    entitled: true,
    config: { productName: 'Acme' },
    brand: { isCustom: true, productName: 'Acme', supportEmail: 'help@acme.io', logoIconUrl: '', logoUrl: '' },
  });
  flagService.isFlagLive = async () => true;
  domainService.resolveBaseUrl = async () => 'https://app.acme.com';
});

afterEach(() => {
  Object.assign(TriggerableEmailTemplate, {
    find: originals.find,
    findOne: originals.findOne,
    findOneAndUpdate: originals.findOneAndUpdate,
    deleteOne: originals.deleteOne,
  });
  brandService.isWhiteLabelEntitled = originals.isWhiteLabelEntitled;
  brandService.getBrandForOrg = originals.getBrandForOrg;
  flagService.isFlagLive = originals.isFlagLive;
  domainService.resolveBaseUrl = originals.resolveBaseUrl;
});

const GOOD_INVITE = '<p>Hi. <a href="{{acceptUrl}}">Join {{orgName}}</a></p>';

describe('list (D26, EML-8)', () => {
  it('lists only client-facing triggers, with audience and required variables', async () => {
    const res = mockRes();
    await controller.listEmailTemplates(req(), res);
    const ids = res.body.triggers.map((t) => t.id).sort();
    assert.deepEqual(ids, ['analysis_ready', 'member_invite', 'monthly_report', 'scan_completed', 'sitemap_changes', 'visibility_audit_lead', 'visibility_audit_ready', 'welcome']);
    const invite = res.body.triggers.find((t) => t.id === 'member_invite');
    assert.equal(invite.audience, 'clients');
    assert.deepEqual(invite.requiredVariables, ['acceptUrl']);
    // The Emails page groups by exactly 'clients' | 'team'.
    const byAudience = Object.fromEntries(res.body.triggers.map((t) => [t.id, t.audience]));
    assert.deepEqual(byAudience, {
      member_invite: 'clients',
      welcome: 'clients',
      monthly_report: 'clients',
      analysis_ready: 'team',
      scan_completed: 'team',
      sitemap_changes: 'team',
      visibility_audit_ready: 'clients',
      visibility_audit_lead: 'team',
    });
    const ready = res.body.triggers.find((t) => t.id === 'visibility_audit_ready');
    assert.deepEqual(ready.requiredVariables, ['reportUrl', 'stopUrl']);
  });

  it('credential and platform-billing triggers are excluded', () => {
    for (const id of ['password_reset', 'verify_email', 'verify_email_link', 'payment_failed', 'credits_low', 'feedback_submitted']) {
      assert.ok(controller.EXCLUDED_TRIGGERS.has(id), id);
    }
  });
});

describe('save (D26, EML-9, EML-14)', () => {
  it('refuses an excluded trigger with 404', async () => {
    const res = mockRes();
    await controller.updateEmailTemplate(req({ params: { triggerId: 'password_reset' }, body: { subject: 'x', html: '<p>{{code}}</p>' } }), res);
    assert.equal(res.statusCode, 404);
    assert.equal(saved.length, 0);
  });

  it('refuses a template without its required placeholder', async () => {
    const res = mockRes();
    await controller.updateEmailTemplate(
      req({ params: { triggerId: 'member_invite' }, body: { subject: 'Join', html: '<p>{{acceptURL}}</p>' } }),
      res
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'MISSING_PLACEHOLDER');
    assert.deepEqual(res.body.missing, ['acceptUrl']);
    assert.equal(saved.length, 0);
  });

  it('sanitizes the HTML it stores and warns about it and unknown placeholders', async () => {
    const res = mockRes();
    await controller.updateEmailTemplate(
      req({
        params: { triggerId: 'member_invite' },
        body: { subject: 'Join {{orgName}} {{oops}}', html: `${GOOD_INVITE}<script>alert(1)</script><form><input></form>` },
      }),
      res
    );
    assert.equal(res.statusCode, 200);
    const stored = saved[0].update.$set.defaultHtml;
    assert.doesNotMatch(stored, /<script|<form|<input/);
    assert.match(stored, /href="\{\{acceptUrl\}\}"/);
    assert.equal(res.body.warnings.length, 2);
    assert.match(res.body.warnings.join(' '), /\{\{oops\}\}/);
  });

  it('stores a clean template byte-identical', async () => {
    const res = mockRes();
    await controller.updateEmailTemplate(req({ params: { triggerId: 'member_invite' }, body: { subject: 'Join', html: GOOD_INVITE } }), res);
    assert.equal(saved[0].update.$set.defaultHtml, GOOD_INVITE);
    assert.deepEqual(res.body.warnings, []);
  });

  it('returns the full row with overrideStale false (EML-14)', async () => {
    const res = mockRes();
    await controller.updateEmailTemplate(req({ params: { triggerId: 'member_invite' }, body: { subject: 'Join', html: GOOD_INVITE } }), res);
    const t = res.body.trigger;
    assert.equal(t.overrideStale, false);
    assert.equal(t.hasTenantOverride, true);
    assert.equal(typeof t.defaultHtml, 'string');
    assert.ok(t.defaultHtml.length > 0);
    assert.equal(t.audience, 'clients');
  });

  it('refuses a multi-line subject', async () => {
    const res = mockRes();
    await controller.updateEmailTemplate(
      req({ params: { triggerId: 'member_invite' }, body: { subject: 'a\r\nBcc: x@y.z', html: GOOD_INVITE } }),
      res
    );
    assert.equal(res.statusCode, 400);
  });
});

describe('preview', () => {
  it('renders a draft with sample data and the org brand, sending nothing', async () => {
    const res = mockRes();
    await controller.previewEmailTemplate(
      req({ params: { triggerId: 'member_invite' }, body: { subject: 'Join {{orgName}}', html: GOOD_INVITE } }),
      res
    );
    assert.equal(res.statusCode, 200);
    assert.match(res.body.html, /href="https:\/\/app\.acme\.com\/accept-invite\?token=sample"/);
    assert.doesNotMatch(res.body.html, /\{\{/);
    assert.equal(mails.length, 0);
  });

  it('renders the current default when no draft is given', async () => {
    const res = mockRes();
    await controller.previewEmailTemplate(req({ params: { triggerId: 'welcome' } }), res);
    assert.equal(res.statusCode, 200);
    assert.match(res.body.subject, /Welcome to Acme!/);
    assert.match(res.body.html, /https:\/\/app\.acme\.com\/login/);
  });

  it('refuses a draft missing its required placeholder', async () => {
    const res = mockRes();
    await controller.previewEmailTemplate(req({ params: { triggerId: 'member_invite' }, body: { subject: 'x', html: '<p>x</p>' } }), res);
    assert.equal(res.statusCode, 400);
  });
});

describe('send test to me (EML-3, EML-9)', () => {
  it("sends only to the caller's account email, through the org", async () => {
    const res = mockRes();
    await controller.sendTestEmailTemplate(
      req({ params: { triggerId: 'member_invite' }, body: { subject: 'Join', html: GOOD_INVITE, to: 'victim@else.com' } }),
      res
    );
    assert.equal(res.statusCode, 200);
    assert.equal(mails.length, 1);
    assert.equal(mails[0].to, 'owner@acme.io');
    assert.equal(String(mails[0].orgId), ORG);
    assert.match(mails[0].subject, /^\[Test\] /);
  });

  it(`allows ${controller.TEST_SEND_LIMIT} per hour per org, then 429`, async () => {
    for (let i = 0; i < controller.TEST_SEND_LIMIT; i++) {
      const res = mockRes();
      await controller.sendTestEmailTemplate(req({ params: { triggerId: 'welcome' } }), res);
      assert.equal(res.statusCode, 200);
    }
    const res = mockRes();
    await controller.sendTestEmailTemplate(req({ params: { triggerId: 'welcome' } }), res);
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.code, 'TEST_SEND_LIMIT');
  });

  it('is refused while impersonating', async () => {
    const res = mockRes();
    await controller.sendTestEmailTemplate(req({ params: { triggerId: 'welcome' }, user: { impersonatedBy: 'admin1' } }), res);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'IMPERSONATION_FORBIDDEN');
    assert.equal(mails.length, 0);
  });

  it('is refused for non-entitled orgs', async () => {
    brandService.isWhiteLabelEntitled = async () => false;
    const res = mockRes();
    await controller.sendTestEmailTemplate(req({ params: { triggerId: 'welcome' } }), res);
    assert.equal(res.statusCode, 403);
    assert.equal(mails.length, 0);
  });
});
