const express = require('express');
const router = express.Router();
require('../middleware/validateIdParams')(router);
const { authenticateToken } = require('../middleware/auth');
const adminController = require('../controllers/adminController');
const emailPortalController = require('../controllers/emailPortalController');
const feedbackController = require('../controllers/feedbackController');
const adminSettingsController = require('../controllers/adminSettingsController');
const adminSessionsController = require('../controllers/adminSessionsController');
const adminBackupsController = require('../controllers/adminBackupsController');
const platformAdminController = require('../controllers/platformAdminController');
const announcementController = require('../controllers/announcementController');

// Admin gate (env-only: ADMIN_EMAILS + ADMIN_EMAILS_2..5; also blocks
// impersonated sessions). See middleware/validateAdmin.
const validateAdmin = require('../middleware/validateAdmin');

// All admin routes require auth + admin email check
const adminMiddleware = [authenticateToken, validateAdmin];

// ─── Admin core routes ──────────────────────────────────────

router.post('/user-lookup', authenticateToken, adminController.userLookup);
router.get('/stats', adminMiddleware, adminController.getDashboardStats);
router.get('/settings', adminMiddleware, adminSettingsController.getSystemSettings);
router.put('/settings', adminMiddleware, adminSettingsController.updateSystemSettings);
// Admin identity is env-only (Phase 2): managed via ADMIN_EMAILS / ADMIN_EMAILS_2..5
// in Railway. Listing stays read-only; the add/remove endpoints are retired (410).
router.get('/settings/admins', adminMiddleware, adminSettingsController.listAdmins);
// Per-org image COGS — the view that says whether /image is behaving after it
// is switched on. Images bill per unit, so a runaway tenant is invisible on
// every token-based chart.
router.get('/image-spend', adminMiddleware, adminSettingsController.getImageSpend);
// Pricing launch (T5): cost per AI Tracker refresh, the launch gate, COGS by
// action with fees, and the tracker cost guard (override audited).
const adminCostsController = require('../controllers/adminCostsController');
router.get('/costs/tracker', adminMiddleware, adminCostsController.getTrackerCosts);
router.get('/costs/summary', adminMiddleware, adminCostsController.getCostSummary);
router.get('/costs/guard', adminMiddleware, adminCostsController.getCostGuard);
router.put('/costs/guard', adminMiddleware, adminCostsController.updateCostGuard);
// Wave 0 (§3.6): first reader for the durable telemetry rollups.
// ?days=30&event=&orgId= — newest first, capped.
const { getUsageRollups } = require('../controllers/observeController');
router.get('/usage-rollups', adminMiddleware, getUsageRollups);
// Wave 4 (§7): the Usage dashboard's read endpoints.
const adminUsageController = require('../controllers/adminUsageController');
router.get('/usage/overview', adminMiddleware, adminUsageController.getUsageOverview);
router.get('/usage/funnels', adminMiddleware, adminUsageController.getUsageFunnels);
router.get('/usage/series', adminMiddleware, adminUsageController.getUsageSeries);
router.get('/usage/conversion', adminMiddleware, adminUsageController.getUsageConversion);
router.get('/usage/retention', adminMiddleware, adminUsageController.getUsageRetention);
router.get('/usage/content', adminMiddleware, adminUsageController.getUsageContent);
const adminEmailsGone = (req, res) =>
  res.status(410).json({
    error:
      'Admin accounts are managed via Railway environment variables (ADMIN_EMAILS…ADMIN_EMAILS_5) and can no longer be changed here.',
  });
router.post('/settings/admins', adminMiddleware, adminEmailsGone);
router.delete('/settings/admins/:email', adminMiddleware, adminEmailsGone);
router.get('/backups', adminMiddleware, adminBackupsController.getBackups);
router.post('/backups/run', adminMiddleware, adminBackupsController.runBackupNow);
router.get('/sessions', adminMiddleware, adminSessionsController.listSessions);
router.delete('/sessions/:sessionId', adminMiddleware, adminSessionsController.revokeSession);
router.post('/users/:userId/revoke-sessions', adminMiddleware, adminSessionsController.revokeAllUserSessions);
router.get('/users', adminMiddleware, adminController.getUsers);
router.get('/subscriptions/stats', adminMiddleware, adminController.getSubscriptionStats);
router.get('/subscriptions', adminMiddleware, adminController.getSubscriptions);
router.get('/organizations', adminMiddleware, adminController.getOrganizations);
router.get('/organizations/:orgId', adminMiddleware, adminController.getOrganizationDetail);
router.put('/organizations/:orgId', adminMiddleware, adminController.updateOrganization);
router.put('/organizations/:orgId/credits', adminMiddleware, adminController.manageOrgCredits);
router.get('/users/:userId', adminMiddleware, adminController.getUserDetail);
router.put('/users/:userId', adminMiddleware, adminController.updateUser);
router.put('/users/:userId/credits', adminMiddleware, adminController.manageUserCredits);
router.put('/users/:userId/quota', adminMiddleware, adminController.manageUserQuota);
router.put('/organizations/:orgId/quota', adminMiddleware, adminController.manageOrgQuota);
router.post('/organizations/:orgId/reset-to-free', adminMiddleware, adminController.resetOrgToFree);
router.put('/organizations/:orgId/plan', adminMiddleware, adminController.overrideOrgPlan);
// px/SPEC.md P6 / D18: deals above 40 clients (applied last by the entitlement overlay).
router.put('/organizations/:orgId/entitlement-overrides', adminMiddleware, adminController.updateEntitlementOverrides);
router.put('/subscriptions/:subId', adminMiddleware, adminController.updateSubscription);
// px/SPEC.md P12: refund by usage (preview without confirm, executes with { confirm: true }).
router.post('/subscriptions/:subId/refund', adminMiddleware, adminController.refundSubscription);
router.get('/credits/stats', adminMiddleware, adminController.getCreditStats);
router.get('/credits/accounts', adminMiddleware, adminController.getCreditAccounts);
router.get('/credits/organizations', adminMiddleware, adminController.getCreditOrganizations);
router.post('/credits/bulk', adminMiddleware, adminController.bulkManageCredits);
router.get('/credits/transactions/export', adminMiddleware, adminController.exportCreditTransactions);
router.delete('/users/:userId', adminMiddleware, adminController.adminDeleteUser);
router.delete('/organizations/:orgId', adminMiddleware, adminController.adminDeleteOrganization);

// ─── Email portal routes ────────────────────────────────────

// wl-fix D30 / RBR-10: platform bulk email never reaches white-label clients
// unless the admin includes them explicitly (middleware/bulkEmailAudience).
const { subscribersAudience, bulkSendAudience } = require('../middleware/bulkEmailAudience');
router.get('/email-portal/subscribers', adminMiddleware, subscribersAudience, emailPortalController.getSubscribedUsers);
router.post('/email-portal/send', adminMiddleware, bulkSendAudience, emailPortalController.sendBulkEmails);
router.post('/email-portal/test', adminMiddleware, emailPortalController.sendTestEmail);
router.get('/email-portal/logs', adminMiddleware, emailPortalController.getSendLogs);
router.get('/email-portal/stats', adminMiddleware, emailPortalController.getPortalStats);
router.get('/email-portal/templates', adminMiddleware, emailPortalController.getTemplates);
router.post('/email-portal/templates', adminMiddleware, emailPortalController.saveTemplate);
router.delete('/email-portal/templates/:id', adminMiddleware, emailPortalController.deleteTemplate);
router.get('/email-portal/triggers', adminMiddleware, emailPortalController.getTriggers);
router.get('/email-portal/triggers/:triggerId/default', adminMiddleware, emailPortalController.getDefaultTemplate);
router.put('/email-portal/triggers/:triggerId/default', adminMiddleware, emailPortalController.updateDefaultTemplate);

// ─── White-label brand configs ──────────────────────────────

const brandController = require('../controllers/brandController');
router.get('/brand-configs', adminMiddleware, brandController.adminListBrandConfigs);
// BRD-17: the platform default brand. Registered BEFORE the :orgId route,
// whose validateIdParams check rejects 'platform' (not an ObjectId) with 400.
// The controller reads the scope from req.params.orgId.
const updatePlatformBrand = (req, res) => {
  req.params.orgId = 'platform';
  return brandController.adminUpdateBrandConfig(req, res);
};
router.put('/brand-configs/platform', adminMiddleware, updatePlatformBrand);
router.put('/brand-configs/:orgId', adminMiddleware, brandController.adminUpdateBrandConfig);

// ─── Admin audit log (Phase 15 — read/export the platform-admin trail) ──
const adminAuditController = require('../controllers/adminAuditController');
router.get('/audit-log', adminMiddleware, adminAuditController.listAuditLog);
router.get('/audit-log/export', adminMiddleware, adminAuditController.exportAuditLog);

// ─── Feedback routes ────────────────────────────────────────

router.get('/feedback', adminMiddleware, feedbackController.getFeedbackList);
router.get('/feedback/stats', adminMiddleware, feedbackController.getFeedbackStats);
router.put('/feedback/:id', adminMiddleware, feedbackController.updateFeedback);

// ─── Announcements (platform broadcast → the notification bell) ──
router.get('/announcements', adminMiddleware, announcementController.listAnnouncements);
router.post('/announcements', adminMiddleware, announcementController.createAnnouncement);
router.patch('/announcements/:id', adminMiddleware, announcementController.updateAnnouncement);

// ─── Platform admin: tenant fleet + health board + impersonation (Phase 19B) ──
// Impersonation endpoints self-gate behind IMPERSONATION_ENABLED (dark default).
router.get('/tenants', adminMiddleware, platformAdminController.getTenants);
router.get('/health-board', adminMiddleware, platformAdminController.getHealthBoard);
router.get('/impersonations', adminMiddleware, platformAdminController.listImpersonations);
router.post('/organizations/:orgId/impersonate', adminMiddleware, platformAdminController.startImpersonation);
// BE-EML: release an org's sender-domain claim (same C4 path as the teardown).
router.post('/organizations/:orgId/email-domain/release', adminMiddleware, platformAdminController.releaseEmailDomain);
router.post('/impersonate/:sessionId/stop', adminMiddleware, platformAdminController.stopImpersonation);

// ─── Newsletter: subscribers (controllers/newsletterSubscriberAdminController) ──
// BLOCK A (subscribers, tags, audience count). Keep flat: adminAuthzCoverage.
// Literal paths (/export, /import) are registered before /:id.
const newsletterSubscribers = require('../controllers/newsletterSubscriberAdminController');
router.get('/newsletter/subscribers', adminMiddleware, newsletterSubscribers.listSubscribers);
router.post('/newsletter/subscribers', adminMiddleware, newsletterSubscribers.createSubscriber);
router.get('/newsletter/subscribers/export', adminMiddleware, newsletterSubscribers.exportSubscribers);
router.post('/newsletter/subscribers/import', adminMiddleware, newsletterSubscribers.importSubscribers);
router.get('/newsletter/subscribers/:id', adminMiddleware, newsletterSubscribers.getSubscriber);
router.patch('/newsletter/subscribers/:id', adminMiddleware, newsletterSubscribers.updateSubscriber);
router.post('/newsletter/subscribers/:id/send-confirmation', adminMiddleware, newsletterSubscribers.sendConfirmation);
router.delete('/newsletter/subscribers/:id', adminMiddleware, newsletterSubscribers.deleteSubscriber);
router.get('/newsletter/tags', adminMiddleware, newsletterSubscribers.listTags);
router.get('/newsletter/audience-count', adminMiddleware, newsletterSubscribers.audienceCount);
// END BLOCK A

// ─── Newsletter: overview, campaigns, settings (controllers/newsletterAdminController) ──
// BLOCK B
const newsletterAdmin = require('../controllers/newsletterAdminController');
router.get('/newsletter/overview', adminMiddleware, newsletterAdmin.getOverview);
router.get('/newsletter/settings', adminMiddleware, newsletterAdmin.getSettings);
router.put('/newsletter/settings', adminMiddleware, newsletterAdmin.updateSettings);
router.post('/newsletter/preview', adminMiddleware, newsletterAdmin.previewCampaign);
router.get('/newsletter/campaigns', adminMiddleware, newsletterAdmin.listCampaigns);
router.post('/newsletter/campaigns', adminMiddleware, newsletterAdmin.createCampaign);
router.get('/newsletter/campaigns/:id', adminMiddleware, newsletterAdmin.getCampaign);
router.patch('/newsletter/campaigns/:id', adminMiddleware, newsletterAdmin.updateCampaign);
router.delete('/newsletter/campaigns/:id', adminMiddleware, newsletterAdmin.deleteCampaign);
router.post('/newsletter/campaigns/:id/duplicate', adminMiddleware, newsletterAdmin.duplicateCampaign);
router.post('/newsletter/campaigns/:id/test', adminMiddleware, newsletterAdmin.testCampaign);
router.post('/newsletter/campaigns/:id/schedule', adminMiddleware, newsletterAdmin.scheduleCampaign);
router.post('/newsletter/campaigns/:id/unschedule', adminMiddleware, newsletterAdmin.unscheduleCampaign);
router.post('/newsletter/campaigns/:id/send', adminMiddleware, newsletterAdmin.sendCampaign);
router.post('/newsletter/campaigns/:id/pause', adminMiddleware, newsletterAdmin.pauseCampaign);
router.post('/newsletter/campaigns/:id/resume', adminMiddleware, newsletterAdmin.resumeCampaign);
router.post('/newsletter/campaigns/:id/cancel', adminMiddleware, newsletterAdmin.cancelCampaign);
router.get('/newsletter/campaigns/:id/report', adminMiddleware, newsletterAdmin.campaignReport);
router.get('/newsletter/campaigns/:id/recipients', adminMiddleware, newsletterAdmin.campaignRecipients);
// END BLOCK B

// ─── Newsletter: segments (controllers/newsletterSegmentController) ──
// BLOCK C (segments CRUD, segment preview count, resend to non-openers)
const newsletterSegments = require('../controllers/newsletterSegmentController');
router.get('/newsletter/segments', adminMiddleware, newsletterSegments.listSegments);
router.post('/newsletter/segments', adminMiddleware, newsletterSegments.createSegment);
router.post('/newsletter/segments/preview', adminMiddleware, newsletterSegments.previewSegment);
router.patch('/newsletter/segments/:id', adminMiddleware, newsletterSegments.updateSegment);
router.delete('/newsletter/segments/:id', adminMiddleware, newsletterSegments.deleteSegment);
router.post('/newsletter/campaigns/:id/resend-non-openers', adminMiddleware, newsletterSegments.resendNonOpeners);
// END BLOCK C

// ─── Newsletter: automations / welcome series (controllers/newsletterAutomationController) ──
// BLOCK D
const newsletterAutomations = require('../controllers/newsletterAutomationController');
router.get('/newsletter/automations/welcome', adminMiddleware, newsletterAutomations.getWelcome);
router.put('/newsletter/automations/welcome', adminMiddleware, newsletterAutomations.updateWelcome);
router.post('/newsletter/automations/welcome/steps/:id/test', adminMiddleware, newsletterAutomations.testStep);
router.post('/newsletter/automations/welcome/steps/:id/resume', adminMiddleware, newsletterAutomations.resumeStep);
// END BLOCK D

// ─── Newsletter: public archive (controllers/newsletterArchiveController) ──
// BLOCK E (publish / unpublish a sent campaign)
const newsletterArchive = require('../controllers/newsletterArchiveController');
router.post('/newsletter/campaigns/:id/archive', adminMiddleware, newsletterArchive.publishCampaign);
// END BLOCK E

// ─── Newsletter: growth (controllers/newsletterGrowthController) ──
// BLOCK F (signup source analytics)
const newsletterGrowth = require('../controllers/newsletterGrowthController');
router.get('/newsletter/growth', adminMiddleware, newsletterGrowth.getGrowth);
// END BLOCK F

// ─── Newsletter: images (controllers/newsletterImageController) ──
// BLOCK G (upload, list recent uploads, delete)
const newsletterImages = require('../controllers/newsletterImageController');
router.get('/newsletter/images', adminMiddleware, newsletterImages.listImages);
router.post('/newsletter/images', adminMiddleware, newsletterImages.uploadImage);
router.delete('/newsletter/images/:id', adminMiddleware, newsletterImages.deleteImage);
// END BLOCK G

module.exports = router;
