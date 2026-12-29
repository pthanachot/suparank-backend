/**
 * wl-fix D29 / contract C7: the impersonation denylist and the route-level
 * denyImpersonation guard. Pure functions; no DB.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { isDeniedForImpersonation, normalizePath } = require('../src/config/impersonationDenylist');
const denyImpersonation = require('../src/middleware/denyImpersonation');

const ORG = '/api/org/organizations/65a1b2c3d4e5f60718293a4b';

describe('isDeniedForImpersonation: D29 routes are denied', () => {
  const denied = [
    ['POST', `${ORG}/members`],
    ['PUT', `${ORG}/members/m1/role`],
    ['PUT', `${ORG}/members/m1/scope`],
    ['PUT', `${ORG}/members/m1/workspaces`],
    ['DELETE', `${ORG}/members/m1`],
    ['DELETE', `${ORG}/invites/i1`],
    ['POST', `${ORG}/invites/i1/resend`],
    ['POST', '/api/invites/accept'],
    ['POST', `${ORG}/transfer-ownership`],
    ['POST', `${ORG}/leave`],
    ['DELETE', '/api/organizations/65a1b2c3d4e5f60718293a4b'],
    ['DELETE', `${ORG}/erase`],
    ['GET', `${ORG}/export`],
    ['GET', '/api/workspace/12/export'],
    ['DELETE', '/api/workspace/12/erase'],
    ['DELETE', '/api/users/me'],
    ['POST', '/api/users/me/cancel-deletion'],
    ['POST', '/api/users/change-password'],
    ['PUT', '/api/users/profile'],
    ['POST', '/api/users/accounts/google/connect'],
    ['DELETE', '/api/users/accounts/google'],
    ['POST', '/api/billing/checkout'],
    ['POST', '/api/billing/customer-portal'],
    ['POST', '/api/billing/cancel'],
    ['POST', '/api/billing/extra-seats'],
    ['POST', '/api/billing/credit-packs/checkout'],
    ['POST', '/api/billing/request-topup'],
    ['POST', `${ORG}/connect/onboard`],
    ['POST', `${ORG}/connect/disconnect`],
    ['POST', `${ORG}/agency-plans`],
    ['POST', `${ORG}/domains`],
    ['DELETE', `${ORG}/domains/d1`],
    ['PUT', `${ORG}/email-domain`],
    ['DELETE', `${ORG}/email-domain`],
    ['PUT', `${ORG}/brand`],
    ['PUT', `${ORG}/email-templates/member_invite`],
    ['DELETE', '/api/workspaces/w1'],
    ['PUT', '/api/workspaces/w1/move'],
    ['POST', '/api/workspaces/w1/members'],
    ['POST', '/api/workspace/12/reports/2026-11/share'],
    ['POST', '/api/workspace/12/report-email/contacts'],
    // R2-10: monthly report delivery actions publish to the client's recipients.
    ['PUT', '/api/workspace/12/report-email'],
    ['DELETE', '/api/workspace/12/report-email/contacts/a@b.test'],
    ['POST', '/api/workspace/12/report-email/deliveries/2026-11/approve'],
    ['POST', '/api/workspace/12/report-email/deliveries/2026-11/pause'],
    ['POST', '/api/workspace/12/report-email/deliveries/2026-11/resume'],
    ['POST', '/api/workspace/12/report-email/deliveries/2026-11/recipients/resend'],
    // Integration round: the new invite routes and the agency console.
    ['POST', '/api/invites/mine/65a1b2c3d4e5f60718293a4c/accept'],
    ['POST', '/api/invites/mine/65a1b2c3d4e5f60718293a4c/decline'],
    ['POST', `${ORG}/console/clients/w1/detach`],
    ['POST', `${ORG}/email-templates/member_invite/test`],
    // AI Visits: the server key (read, replace, or a new site's key in the
    // create answer) and deleting a tracked site.
    ['POST', '/api/workspace/12/ai-visits'],
    ['GET', '/api/workspace/12/ai-visits/65a1b2c3d4e5f60718293a4b/install'],
    ['GET', '/api/workspace/12/ai-visits/65a1b2c3d4e5f60718293a4b/plugin.zip'],
    ['POST', '/api/workspace/12/ai-visits/65a1b2c3d4e5f60718293a4b/rotate'],
    ['DELETE', '/api/workspace/12/ai-visits/65a1b2c3d4e5f60718293a4b'],
    // Client Dashboard: change what the client sees, or open it to outsiders.
    ['POST', '/api/workspace/12/client-dashboards/65a1b2c3d4e5f60718293a4b/publish'],
    ['POST', '/api/workspace/12/client-dashboards/65a1b2c3d4e5f60718293a4b/share'],
    ['PATCH', '/api/workspace/12/client-dashboards/65a1b2c3d4e5f60718293a4b/share'],
    ['POST', '/api/workspace/12/client-dashboards/65a1b2c3d4e5f60718293a4b/share/restore'],
    ['POST', '/api/workspace/12/client-dashboards/65a1b2c3d4e5f60718293a4b/share/rotate'],
    ['PATCH', '/api/workspace/12/client-dashboards/65a1b2c3d4e5f60718293a4b/mail'],
    ['POST', '/api/workspace/12/client-dashboards/65a1b2c3d4e5f60718293a4b/mail/people'],
    ['POST', '/api/workspace/12/client-dashboards/65a1b2c3d4e5f60718293a4b/mail/test'],
    // AI Audits (aud/SPEC.md): spend, publish, email a prospect, send leads
    // elsewhere, create a client, destroy or take out personal data.
    ['PUT', `${ORG}/visibility-audits/page`],
    ['POST', `${ORG}/visibility-audits/page/webhook/secret`],
    ['POST', `${ORG}/visibility-audits/page/webhook/test`],
    ['POST', `${ORG}/visibility-audits/page/webhook/deliveries/65a1b2c3d4e5f60718293a4b/retry`],
    ['POST', `${ORG}/visibility-audits/audits`],
    ['POST', `${ORG}/visibility-audits/audits/batch`],
    ['PUT', `${ORG}/visibility-audits/audits/65a1b2c3d4e5f60718293a4b/edits`],
    ['POST', `${ORG}/visibility-audits/audits/65a1b2c3d4e5f60718293a4b/link`],
    ['POST', `${ORG}/visibility-audits/leads/65a1b2c3d4e5f60718293a4b/run`],
    ['POST', `${ORG}/visibility-audits/leads/65a1b2c3d4e5f60718293a4b/convert`],
    ['DELETE', `${ORG}/visibility-audits/leads/65a1b2c3d4e5f60718293a4b`],
    ['GET', `${ORG}/visibility-audits/leads/export?status=new`],
    ['POST', `${ORG}/visibility-audits`],
    ['POST', `${ORG}/visibility-audits/some/later/route`],
  ];
  for (const [m, p] of denied) {
    it(`${m} ${p}`, () => assert.equal(isDeniedForImpersonation(m, p), true));
  }
});

describe('isDeniedForImpersonation: support work stays open', () => {
  const open = [
    ['GET', `${ORG}/members`],
    ['GET', `${ORG}/brand`],
    ['GET', '/api/billing/status'],
    ['GET', '/api/workspace/12/content'],
    ['POST', '/api/workspace/12/content'],
    ['PUT', '/api/workspaces/w1'],
    ['PUT', '/api/workspaces/w1/activate'],
    ['GET', `${ORG}/domains`],
    ['DELETE', '/api/workspace/12/reports/2026-11/share'],
    ['GET', '/api/invites/lookup?token=abc'],
    ['GET', '/api/invites/mine'],
    ['GET', `${ORG}/console/overview`],
    ['GET', '/api/workspace/12/report-email'],
    // AI Visits dashboards and setup status stay open for support work.
    ['GET', '/api/workspace/12/ai-visits'],
    ['GET', '/api/workspace/12/ai-visits/65a1b2c3d4e5f60718293a4b/overview?range=28d'],
    ['POST', '/api/workspace/12/ai-visits/65a1b2c3d4e5f60718293a4b/check'],
    ['PATCH', '/api/workspace/12/ai-visits/65a1b2c3d4e5f60718293a4b'],
    // Client Dashboard: looking, building, and turning a link off.
    ['GET', '/api/workspace/12/client-dashboards'],
    ['PATCH', '/api/workspace/12/client-dashboards/65a1b2c3d4e5f60718293a4b'],
    ['POST', '/api/workspace/12/client-dashboards/65a1b2c3d4e5f60718293a4b/data'],
    ['DELETE', '/api/workspace/12/client-dashboards/65a1b2c3d4e5f60718293a4b/share'],
    ['GET', '/api/workspace/12/client-dashboards/65a1b2c3d4e5f60718293a4b/mail'],
    ['POST', '/api/workspace/12/client-dashboards/65a1b2c3d4e5f60718293a4b/mail/preview'],
    ['DELETE', '/api/workspace/12/client-dashboards/65a1b2c3d4e5f60718293a4b/mail/people/65a1b2c3d4e5f60718293a4b'],
    // AI Audits: looking, correcting a lead, and the free question preview.
    ['GET', `${ORG}/visibility-audits/overview`],
    ['GET', `${ORG}/visibility-audits/leads?view=hot`],
    ['GET', `${ORG}/visibility-audits/leads/65a1b2c3d4e5f60718293a4b`],
    ['GET', `${ORG}/visibility-audits/leads/65a1b2c3d4e5f60718293a4b/convert`],
    ['GET', `${ORG}/visibility-audits/audits/65a1b2c3d4e5f60718293a4b/pdf`],
    ['PUT', `${ORG}/visibility-audits/leads/65a1b2c3d4e5f60718293a4b`],
    ['POST', `${ORG}/visibility-audits/questions/preview`],
  ];
  for (const [m, p] of open) {
    it(`${m} ${p}`, () => assert.equal(isDeniedForImpersonation(m, p), false));
  }
});

describe('isDeniedForImpersonation: path tricks fail closed', () => {
  it('ignores the query string', () => {
    assert.equal(isDeniedForImpersonation('POST', '/api/billing/checkout?x=1'), true);
  });
  it('is case-insensitive like Express routing', () => {
    assert.equal(isDeniedForImpersonation('post', '/API/Billing/Checkout'), true);
  });
  it('tolerates a trailing slash and repeated slashes', () => {
    assert.equal(isDeniedForImpersonation('POST', `${ORG}/members/`), true);
    assert.equal(isDeniedForImpersonation('POST', '/api//billing///cancel'), true);
  });
  it('denies encoded slashes and dots, and missing input', () => {
    assert.equal(isDeniedForImpersonation('GET', '/api/workspace/12%2Fexport'), true);
    assert.equal(isDeniedForImpersonation('GET', '/api/workspace/%2e%2e/x'), true);
    assert.equal(isDeniedForImpersonation('', '/api/x'), true);
    assert.equal(isDeniedForImpersonation('GET', ''), true);
    assert.equal(isDeniedForImpersonation('GET', 'api/x'), true);
    assert.equal(isDeniedForImpersonation('GET', undefined), true);
  });
  it('normalizePath keeps the root', () => {
    assert.equal(normalizePath('/'), '/');
    assert.equal(normalizePath('/a//b/'), '/a/b');
  });
});

describe('denyImpersonation middleware', () => {
  function res() {
    const r = { statusCode: 200, body: null };
    r.status = (c) => { r.statusCode = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    return r;
  }
  it('answers 403 IMPERSONATION_FORBIDDEN for an impersonated session', () => {
    const r = res();
    let nexted = false;
    denyImpersonation({ user: { userId: 'u', impersonatedBy: 'admin' } }, r, () => { nexted = true; });
    assert.equal(nexted, false);
    assert.equal(r.statusCode, 403);
    assert.equal(r.body.code, 'IMPERSONATION_FORBIDDEN');
    assert.ok(!/—|;/.test(r.body.error));
  });
  it('passes a normal session', () => {
    let nexted = false;
    denyImpersonation({ user: { userId: 'u' } }, res(), () => { nexted = true; });
    assert.equal(nexted, true);
  });
});
