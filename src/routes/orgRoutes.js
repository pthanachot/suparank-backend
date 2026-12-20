const express = require('express');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const orgMemberController = require('../controllers/orgMemberController');
const tierController = require('../controllers/tierController');
const creditController = require('../controllers/creditController');
const { authenticateToken } = require('../middleware/auth');
const denyImpersonation = require('../middleware/denyImpersonation');

// ISO-19: ids validated here are not in the shared ID_PARAMS list. A strict
// 24-hex check, so a malformed id is a 400 instead of a CastError 500.
for (const name of ['inviteId', 'planId']) {
  router.param(name, (req, res, next, value) => {
    if (!/^[a-f0-9]{24}$/i.test(String(value))) {
      return res.status(400).json({ error: `Invalid ${name}` });
    }
    return next();
  });
}

// All org routes require authentication
router.use(authenticateToken);

// Available roles (global, not org-scoped)
router.get('/roles', orgMemberController.listRoles);

// Feature flags (global, not org-scoped)
router.get('/feature-flags', orgMemberController.listFeatureFlags);

// Tier info (org's plan, limits, and current usage)
router.get('/tier-info', tierController.getTierInfo);

// Credit balance and history
router.get('/credits', creditController.getCredits);
router.get('/credits/history', creditController.getCreditHistory);

// Org-scoped member management. D29 / MEM-14: an impersonation session can
// never invite, change roles or scope, remove members or touch invites (each
// of those can mint access that outlives the 30-minute token). The central
// denylist in authenticateToken (contract C7) covers this too; the route
// guards keep it true even if that list drifts.
// ISO-16: the member lock check (RESOURCE_LOCKED) runs inside the PUT
// :memberId handlers, after the caller is authorized for the org. As route
// middleware it answered before authorization, so anyone could probe whether a
// member id was locked.
router.get('/organizations/:orgId/members', orgMemberController.listMembers);
router.post('/organizations/:orgId/members', denyImpersonation, orgMemberController.inviteMember);
router.put('/organizations/:orgId/members/:memberId/role', denyImpersonation, orgMemberController.changeRole);
router.put('/organizations/:orgId/members/:memberId/scope', denyImpersonation, orgMemberController.updateMemberScope);
router.put('/organizations/:orgId/members/:memberId/workspaces', denyImpersonation, orgMemberController.setMemberWorkspaces);
router.delete('/organizations/:orgId/members/:memberId', denyImpersonation, orgMemberController.removeMember);
router.delete('/organizations/:orgId/invites/:inviteId', denyImpersonation, orgMemberController.revokeInvite);
router.post('/organizations/:orgId/invites/:inviteId/resend', denyImpersonation, orgMemberController.resendInvite);
router.get('/organizations/:orgId/audit-log', orgMemberController.listAuditLog);

// White-label brand settings — Phase 8: behind the whiteLabel launch flag
// (ops kill-switch, same dark-ship semantics as customDomains below; the
// agency-tier entitlement is enforced separately in brandService, which
// checks :orgId's tier — see configFeatureFlags for why the flag itself
// carries no minimumPlan).
const brandController = require('../controllers/brandController');
const { requireFeature: rfFlag } = require('../middleware/permissions');
const rfWhiteLabel = rfFlag('whiteLabel');
router.get('/organizations/:orgId/brand', rfWhiteLabel, brandController.getOrgBrand);
router.put('/organizations/:orgId/brand', rfWhiteLabel, brandController.updateOrgBrand);
// SPEC-ASSETS: upload the agency logo or icon (raw image body, parsed in the
// controller after the access checks).
router.post('/organizations/:orgId/brand/logo', rfWhiteLabel, brandController.uploadOrgBrandLogo);

// Tenant custom domains — behind the 'customDomains' feature flag
// (enabled+implemented in configFeatureFlags.js; ships dark until launch).
const domainController = require('../controllers/domainController');
const { requireFeature } = require('../middleware/permissions');
const rfDomains = requireFeature('customDomains');
// Pricing launch S1: list and delete keep working for an org that already has
// domains if the platform setup (Cloudflare env) drops out after launch.
const rfDomainsManage = requireFeature('customDomains', { readiness: 'manage' });
router.get('/organizations/:orgId/domains', rfDomainsManage, domainController.listDomains);
router.post('/organizations/:orgId/domains', rfDomains, domainController.addDomain);
router.post('/organizations/:orgId/domains/:domainId/verify', rfDomains, domainController.verifyDomain);
router.put('/organizations/:orgId/domains/:domainId/primary', rfDomains, domainController.setPrimaryDomain);
router.delete('/organizations/:orgId/domains/:domainId', rfDomainsManage, domainController.deleteDomain);

// Data export (Phase 18B) — full-org tar.gz for offboarding + GDPR portability.
// Owner/org-admin only (enforced in the controller); gated dark behind dataExport.
const exportController = require('../controllers/exportController');
router.get('/organizations/:orgId/export', requireFeature('dataExport'), exportController.exportOrg);

// Data erasure (Phase 18C, DARK) — hard-delete an entire org (owner-only,
// name-confirmed in the controller) for account closure / GDPR right-to-erasure.
const erasureController = require('../controllers/erasureController');
// Org erasure is destructive account-seizure — forbidden while impersonating.
router.delete('/organizations/:orgId/erase', denyImpersonation, requireFeature('dataErasure'), erasureController.eraseOrg);

// White-label email — sender domain (Phase 11), behind the whiteLabelEmail flag
const emailDomainController = require('../controllers/emailDomainController');
const rfWlEmail = requireFeature('whiteLabelEmail');
router.get('/organizations/:orgId/email-domain', rfWlEmail, emailDomainController.getEmailDomain);
router.put('/organizations/:orgId/email-domain', rfWlEmail, emailDomainController.setEmailDomain);
router.post('/organizations/:orgId/email-domain/verify', rfWlEmail, emailDomainController.verifyEmailDomain);
router.delete('/organizations/:orgId/email-domain', rfWlEmail, emailDomainController.removeEmailDomain);

// White-label email — per-tenant templates (Phase 12), behind the whiteLabelEmail flag
const tenantEmailTemplateController = require('../controllers/tenantEmailTemplateController');
router.get('/organizations/:orgId/email-templates', rfWlEmail, tenantEmailTemplateController.listEmailTemplates);
router.put('/organizations/:orgId/email-templates/:triggerId', rfWlEmail, tenantEmailTemplateController.updateEmailTemplate);
router.delete('/organizations/:orgId/email-templates/:triggerId', rfWlEmail, tenantEmailTemplateController.resetEmailTemplate);
// D26 / EML-9: render a draft with sample data, and send a test to the
// caller's own address (rate limited per org in the controller).
router.post('/organizations/:orgId/email-templates/:triggerId/preview', rfWlEmail, tenantEmailTemplateController.previewEmailTemplate);
router.post('/organizations/:orgId/email-templates/:triggerId/test', rfWlEmail, denyImpersonation, tenantEmailTemplateController.sendTestEmailTemplate);

// Per-workspace usage (agency cost-visibility) — READ-ONLY, owner/org-admin.
// Token-based proxy from AgentUsageLog; NOT credit attribution (see usageService).
const usageController = require('../controllers/usageController');
router.get('/organizations/:orgId/usage/by-workspace', usageController.getWorkspaceUsage);

// SaaS mode — Stripe Connect onboarding + agency-defined client plans
// (Phase 16), behind the saasMode flag. Ships DARK until the flag flips live.
const connectController = require('../controllers/connectController');
const agencyPlanController = require('../controllers/agencyPlanController');
const rfSaas = requireFeature('saasMode');
// Pricing launch S1: reads and wind-down (status, disconnect, plan list and
// delete, console, detach) keep working for an org that already has a Connect
// account, plans or clients if the platform setup drops out after launch.
const rfSaasManage = requireFeature('saasMode', { readiness: 'manage' });
router.post('/organizations/:orgId/connect/onboard', rfSaas, connectController.startConnectOnboarding);
router.get('/organizations/:orgId/connect/status', rfSaasManage, connectController.getConnectStatus);
router.post('/organizations/:orgId/connect/disconnect', rfSaasManage, connectController.disconnect);
router.get('/organizations/:orgId/agency-plans', rfSaasManage, agencyPlanController.listPlans);
router.post('/organizations/:orgId/agency-plans', rfSaas, agencyPlanController.createPlan);
router.put('/organizations/:orgId/agency-plans/:planId', rfSaas, agencyPlanController.updatePlan);
router.delete('/organizations/:orgId/agency-plans/:planId', rfSaasManage, agencyPlanController.deletePlan);

// Phase 19 — agency console (read-only client roster + overview).
const agencyConsoleController = require('../controllers/agencyConsoleController');
router.get('/organizations/:orgId/console/roster', rfSaasManage, agencyConsoleController.getRoster);
router.get('/organizations/:orgId/console/overview', rfSaasManage, agencyConsoleController.getOverview);
// ISO-5 / D27: owner-only "Stop client billing" (cancels the client's
// subscription on the connected account and unlocks the workspace). Moves
// money, so never while impersonating (the handler refuses it too).
router.post('/organizations/:orgId/console/clients/:workspaceId/detach', rfSaasManage, denyImpersonation, agencyConsoleController.detachClient);

// Ownership transfer is an account-seizure op — forbidden while impersonating.
router.post('/organizations/:orgId/transfer-ownership', denyImpersonation, orgMemberController.transferOwnership);
router.post('/organizations/:orgId/leave', denyImpersonation, orgMemberController.leaveOrganization);

module.exports = router;
