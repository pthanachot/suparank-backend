/**
 * Admin audit action taxonomy (Phase 13) — the single source of truth for the
 * dot-notation `action` strings written to AdminAuditLog. Phase 14 instrumentation
 * imports these so action names can't drift/typo across call sites.
 *
 * Convention: `admin.<area>.<verb>`. targetType is chosen per call (see the model).
 */
const ADMIN_AUDIT_ACTIONS = Object.freeze({
  // users
  USER_UPDATE: 'admin.user.update',
  USER_DELETE: 'admin.user.delete',
  USER_CREDITS: 'admin.user.credits',
  USER_QUOTA: 'admin.user.quota',

  // organizations
  ORG_UPDATE: 'admin.org.update',
  ORG_DELETE: 'admin.org.delete',
  ORG_CREDITS: 'admin.org.credits',
  ORG_QUOTA: 'admin.org.quota',
  ORG_RESET_FREE: 'admin.org.reset_to_free',
  ORG_PLAN_OVERRIDE: 'admin.org.plan_override',
  ORG_ENTITLEMENTS: 'admin.org.entitlement_overrides',

  // billing
  SUB_UPDATE: 'admin.sub.update',
  SUB_REFUND: 'admin.sub.refund',
  CREDITS_BULK: 'admin.credits.bulk',

  // system
  SETTINGS_UPDATE: 'admin.settings.update',
  BACKUP_RUN: 'admin.backup.run',

  // sessions
  SESSION_REVOKE: 'admin.session.revoke',
  SESSION_REVOKE_ALL: 'admin.session.revoke_all',

  // email portal
  EMAIL_SEND: 'admin.email.send',
  EMAIL_TEMPLATE_SAVE: 'admin.email.template_save',
  EMAIL_TEMPLATE_DELETE: 'admin.email.template_delete',
  EMAIL_DEFAULT_UPDATE: 'admin.email.default_update',

  // white-label brand
  BRAND_UPDATE: 'admin.brand.update',
  // white-label sender domain (BE-EML: release a stuck or disputed claim)
  EMAIL_DOMAIN_RELEASE: 'admin.email_domain.release',

  // announcements
  ANNOUNCEMENT_CREATE: 'admin.announcement.create',
  ANNOUNCEMENT_UPDATE: 'admin.announcement.update',

  // impersonation
  IMPERSONATE_START: 'admin.impersonate.start',
  IMPERSONATE_STOP: 'admin.impersonate.stop',

  // newsletter (targetType 'newsletter')
  NEWSLETTER_SETTINGS_UPDATE: 'admin.newsletter.settings_update',
  NEWSLETTER_SUBSCRIBER_CREATE: 'admin.newsletter.subscriber_create',
  NEWSLETTER_SUBSCRIBER_UPDATE: 'admin.newsletter.subscriber_update',
  NEWSLETTER_SUBSCRIBER_DELETE: 'admin.newsletter.subscriber_delete',
  NEWSLETTER_IMPORT: 'admin.newsletter.import',
  NEWSLETTER_CAMPAIGN_CREATE: 'admin.newsletter.campaign_create',
  NEWSLETTER_CAMPAIGN_UPDATE: 'admin.newsletter.campaign_update',
  NEWSLETTER_CAMPAIGN_DELETE: 'admin.newsletter.campaign_delete',
  NEWSLETTER_CAMPAIGN_SCHEDULE: 'admin.newsletter.campaign_schedule',
  NEWSLETTER_CAMPAIGN_SEND: 'admin.newsletter.campaign_send',
  NEWSLETTER_CAMPAIGN_PAUSE: 'admin.newsletter.campaign_pause',
  NEWSLETTER_CAMPAIGN_CANCEL: 'admin.newsletter.campaign_cancel',
  NEWSLETTER_TEST_SEND: 'admin.newsletter.test_send',
  NEWSLETTER_SEGMENT_SAVE: 'admin.newsletter.segment_save',
  NEWSLETTER_SEGMENT_DELETE: 'admin.newsletter.segment_delete',
  NEWSLETTER_AUTOMATION_UPDATE: 'admin.newsletter.automation_update',
  NEWSLETTER_ARCHIVE_PUBLISH: 'admin.newsletter.archive_publish',
  NEWSLETTER_IMAGE_UPLOAD: 'admin.newsletter.image_upload',
  NEWSLETTER_IMAGE_DELETE: 'admin.newsletter.image_delete',
  // Publish monitor (pub/SPEC.md D17): the SupaRank team runs the provider
  // checks, acknowledges a reason, or marks a new platform version as tested.
  PUBLISHING_MONITOR_RUN: 'admin.publishing.monitor_run',
  PUBLISHING_REASON_ACKNOWLEDGE: 'admin.publishing.reason_acknowledge',
  PUBLISHING_VERSION_VERIFY: 'admin.publishing.version_verify',
  // Pricing launch (T5): the AI Tracker cost guard override (targetType 'system').
  TRACKER_COST_GUARD_OVERRIDE: 'admin.tracker_cost_guard.override',
  // Analytics: an email address was shown (targetType 'user').
  INSIGHTS_ACCOUNT_OPEN: 'admin.insights.account_open',
});

module.exports = ADMIN_AUDIT_ACTIONS;
