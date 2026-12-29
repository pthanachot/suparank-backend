'use strict';

/**
 * Every feature and every action of the product, with the backend routes that
 * mean "this action was used" (notes: the tracking contract, section 4).
 *
 * A NEW ROUTE needs a line here: either in an action of a feature, or in
 * NOT_A_FEATURE with a reason. tests/featureCatalog.test.js reads the routers
 * and fails for a route that is missing, listed twice or no longer there.
 * Routes under /api/admin/ need no line (our own staff, never counted).
 *
 * Short prefixes, written out by full():
 *   W = /api/workspace/:workspaceNumber   C = W/content/:contentNumber
 *   T = W/ai-tracker                      M = W/ai-tracker/monitors/:monitorId
 *   D = W/client-dashboards/:dashboardId  O = /api/org/organizations/:orgId
 *   V = O/visibility-audits
 *
 * Action = [key, label, 'do' | 'see', [routes], creditCostKey?]
 *   'do'  counts as used
 *   'see' is reading: counted and shown in the detail panel, but not "used"
 */
const W = '/api/workspace/:workspaceNumber';
const O = '/api/org/organizations/:orgId';
const SHORT = {
  W,
  C: `${W}/content/:contentNumber`,
  T: `${W}/ai-tracker`,
  M: `${W}/ai-tracker/monitors/:monitorId`,
  D: `${W}/client-dashboards/:dashboardId`,
  O,
  V: `${O}/visibility-audits`,
};

/** 'GET W/content' to 'GET /api/workspace/:workspaceNumber/content'. */
function full(route) {
  const at = route.indexOf(' ');
  const path = route.slice(at + 1).replace(/^([WCTMDOV])(?=\/|$)/, (m) => SHORT[m]);
  return `${route.slice(0, at)} ${path}`;
}

const FEATURE_LIST = [
  { key: 'editor', name: 'Content editor', area: 'write',
    pages: ['/workspace/[n]/content-editors', '/workspace/[n]/content', '/workspace/[n]/drafts', '/workspace/[n]/drafts/[id]', '/workspace/[n]/new/[id]'],
    actions: [
      ['create', 'Create an article', 'do', ['POST W/content'], 'articleGenerate'],
      ['open', 'Open an article', 'see', ['GET C']],
      ['edit', 'Edit an article (automatic saves)', 'do', ['PUT C']],
      ['delete', 'Delete an article', 'do', ['DELETE C']],
      ['favorite', 'Mark as favorite', 'do', ['PUT C/favorite']],
      ['import-url', 'Import from a web address', 'do', ['POST C/import-url'], 'importUrl'],
      ['comment', 'Comment', 'do', ['POST C/comments', 'PUT C/comments/:commentId', 'DELETE C/comments/:commentId', 'POST C/comments/:commentId/replies']],
      ['version', 'Save or manage a version', 'do', ['POST C/versions', 'PATCH C/versions/:versionId', 'DELETE C/versions/:versionId']],
      ['see-versions', 'Look at versions', 'see', ['GET C/versions']],
    ] },
  { key: 'ai-writer', name: 'AI writer', area: 'write', pages: [],
    actions: [
      ['run', 'Ask the AI writer', 'do', ['POST C/ai/agent']],
      ['chat', 'Chat about the article', 'do', ['POST C/ai/chat'], 'aiChatMessage'],
      ['answer', 'Answer a question of the AI', 'do', ['POST C/ai/clarify-answer', 'POST C/ai/plan-confirm', 'POST C/ai/steer']],
      ['stop', 'Stop a run', 'do', ['POST C/ai/stop', 'POST C/ai/stop-revert']],
      ['plan', 'Make a plan', 'do', ['POST C/plan/enter', 'POST C/plan/fast', 'PATCH C/plan', 'POST C/plan/reopen', 'POST C/plan/continue']],
      ['plan-approve', 'Approve a plan', 'do', ['POST C/plan/approve']],
      ['plan-reject', 'Turn down a plan', 'do', ['POST C/plan/reject', 'POST C/plan/withdraw']],
      ['thread', 'Manage chats', 'do', ['POST C/ai/threads', 'POST C/ai/threads/:threadId/activate', 'PATCH C/ai/threads/:threadId', 'DELETE C/ai/threads/:threadId']],
      ['voice', 'Choose a voice for the article', 'do', ['PUT C/ai/voice']],
    ] },
  { key: 'ai-edit', name: 'AI edit of a text part', area: 'write', pages: [],
    actions: [['edit', 'Change selected text with AI', 'do', ['POST C/ai/inline-edit'], 'inlineAction']] },
  { key: 'images', name: 'Images in articles', area: 'write', pages: [],
    actions: [
      ['generate', 'Make an image with AI', 'do', ['POST C/ai/generate-image'], 'imageGenerate'],
      ['upload', 'Upload an image', 'do', ['POST C/ai/upload-image']],
    ] },
  { key: 'content-score', name: 'Content score', area: 'write', pages: [],
    actions: [
      ['analyze', 'Analyze a keyword', 'do', ['POST C/analyze', 'POST C/retry-analysis']],
      ['rescore', 'Score again', 'do', ['POST C/reanalyze'], 'reScore'],
      ['audit', 'Run the content audit', 'do', ['POST C/audit'], 'contentAudit'],
      ['quality', 'Check the writing quality', 'do', ['POST C/writing-quality']],
      ['outline', 'Make a new outline', 'do', ['POST C/regenerate-outline'], 'briefOutline'],
      ['review', 'Work through the review list', 'do', ['PUT C/review-list/items/:itemId', 'POST C/ai/review-list/recheck']],
    ] },
  { key: 'internal-links', name: 'Internal links', area: 'write', pages: [],
    actions: [
      ['suggest', 'Find internal links', 'do', ['POST C/internal-links'], 'internalLinks'],
      ['see', 'Look at link ideas', 'see', ['GET C/internal-links']],
    ] },
  { key: 'opportunities', name: 'Opportunities', area: 'write', pages: [],
    actions: [
      ['see', 'Look at opportunities', 'see', ['GET W/opportunities', 'GET C/opportunities']],
      ['act', 'Apply or dismiss an opportunity', 'do', ['POST W/opportunities/:opportunityId/apply', 'POST W/opportunities/:opportunityId/dismiss']],
      ['results', 'Look at results of an article', 'see', ['GET C/outcomes', 'GET C/movement']],
    ] },
  { key: 'keyword-research', name: 'Keyword Research', area: 'research', pages: ['/workspace/[n]/keyword-research'],
    actions: [
      ['search', 'Search keywords', 'do', ['POST W/keywords/search'], 'keywordLookup'],
      ['detail', 'Open a keyword', 'see', ['GET W/keywords/detail']],
      ['history', 'Open or delete an old search', 'see', ['GET W/keywords/cached', 'DELETE W/keywords/history/:historyId']],
    ] },
  { key: 'topical-map', name: 'Topical Map', area: 'research', pages: ['/workspace/[n]/topical-map'],
    actions: [
      ['run', 'Build a map', 'do', ['POST W/search-clusters'], 'clusteringRun'],
      ['open', 'Open a map', 'see', ['GET W/search-clusters/:runId/map']],
      ['delete', 'Delete a map', 'do', ['DELETE W/search-clusters/:runId']],
    ] },
  { key: 'ai-tracker', name: 'AI Tracker', area: 'track', pages: ['/workspace/[n]/ai-tracker'],
    actions: [
      ['setup', 'Set up a tracker', 'do', ['POST T/setup', 'POST T/monitors']],
      ['settings', 'Change or delete a tracker', 'do', ['PUT T', 'PUT M', 'DELETE M', 'POST T/own-domains', 'POST M/own-domains']],
      ['suggest', 'Ask for prompt ideas', 'do', ['POST T/suggest-prompts'], 'promptResearch'],
      ['add-prompt', 'Add a prompt', 'do', ['POST T/prompts', 'POST M/prompts', 'POST C/track-keyword']],
      ['edit-prompt', 'Change or delete prompts', 'do', ['POST T/prompts/bulk-delete', 'POST T/prompts/bulk-update', 'PUT T/prompts/:promptId', 'DELETE T/prompts/:promptId',
        'POST M/prompts/bulk-delete', 'POST M/prompts/bulk-update', 'PUT M/prompts/:promptId', 'DELETE M/prompts/:promptId', 'DELETE C/track-keyword']],
      ['correct', 'Correct an answer', 'do', ['POST T/prompts/:promptId/corrections', 'POST M/prompts/:promptId/corrections']],
      ['refresh-all', 'Refresh all prompts', 'do', ['POST T/scan', 'POST M/scan'], 'trackerRefreshAll'],
      ['refresh-one', 'Refresh one prompt', 'do', ['POST T/prompts/:promptId/refresh', 'POST M/prompts/:promptId/refresh'], 'trackerRefreshSingle'],
      ['retry', 'Retry failed checks', 'do', ['POST T/scan/retry-failed', 'POST M/scan/retry-failed']],
      ['competitors', 'Change competitors', 'do', ['POST T/competitors', 'DELETE T/competitors/:competitorId', 'POST T/competitors/dismiss', 'POST T/competitors/undismiss',
        'POST M/competitors', 'DELETE M/competitors/:competitorId', 'POST M/competitors/dismiss', 'POST M/competitors/undismiss']],
      ['action-items', 'Work through action items', 'do', ['POST T/action-items', 'POST M/action-items']],
      ['answers', 'Read answers and changes', 'see', ['GET T/scan-details', 'GET M/scan-details', 'GET T/changes', 'GET M/changes', 'GET M/prompts/:promptId/history']],
    ] },
  { key: 'ai-visits', name: 'AI Visits', area: 'track', pages: ['/workspace/[n]/ai-visits'],
    actions: [
      ['add-site', 'Add a website', 'do', ['POST W/ai-visits']],
      ['settings', 'Change or delete a website', 'do', ['PATCH W/ai-visits/:siteId', 'DELETE W/ai-visits/:siteId', 'POST W/ai-visits/:siteId/rotate']],
      ['install', 'Open the install steps', 'see', ['GET W/ai-visits/:siteId/install']],
      ['plugin', 'Download the WordPress plugin', 'do', ['GET W/ai-visits/:siteId/plugin.zip']],
      ['check', 'Check the install', 'do', ['POST W/ai-visits/:siteId/check', 'POST W/ai-visits/:siteId/access/refresh']],
      ['overview', 'Look at the numbers', 'see', ['GET W/ai-visits/:siteId/overview', 'GET W/ai-visits/:siteId/referrals', 'GET W/ai-visits/:siteId/pages', 'GET W/ai-visits/:siteId/access']],
      ['export', 'Download the pages as CSV', 'do', ['GET W/ai-visits/:siteId/pages.csv']],
    ] },
  { key: 'custom-voice', name: 'Custom Voice', area: 'write', pages: ['/workspace/[n]/custom-voice'],
    actions: [
      ['create', 'Create a voice', 'do', ['POST W/brand-voice/voices', 'POST W/brand-voice/voices/:brandVoiceId/duplicate']],
      ['save', 'Save a voice', 'do', ['PUT W/brand-voice', 'PUT W/brand-voice/voices/:brandVoiceId']],
      ['draft', 'Draft a voice from a source', 'do', ['POST W/brand-voice/draft']],
      ['test', 'Test a voice', 'do', ['POST W/brand-voice/test'], 'brandVoiceTest'],
      ['switch', 'Turn a voice on or off, or delete it', 'do', ['PATCH W/brand-voice/voices/:brandVoiceId/toggle', 'DELETE W/brand-voice/voices/:brandVoiceId']],
    ] },
  { key: 'pro-voices', name: 'Pro voices', area: 'write', pages: [],
    actions: [['use', 'Turn on or copy a pro voice', 'do', ['PATCH W/brand-voice/pro-voices/:slug/toggle', 'POST W/brand-voice/pro-voices/:slug/copy']]] },
  { key: 'avatars', name: 'Avatars', area: 'write', pages: [],
    actions: [
      ['create', 'Create an avatar', 'do', ['POST W/brand-voice/avatars']],
      ['save', 'Change or delete an avatar', 'do', ['PUT W/brand-voice/avatars/:avatarId', 'PATCH W/brand-voice/avatars/:avatarId', 'PATCH W/brand-voice/avatars/:avatarId/toggle',
        'PATCH W/brand-voice/avatars/:avatarId/preview-topic', 'DELETE W/brand-voice/avatars/:avatarId', 'POST W/brand-voice/avatars/:avatarId/image', 'DELETE W/brand-voice/avatars/:avatarId/image']],
      ['samples', 'Add writing samples', 'do', ['POST W/brand-voice/avatars/:avatarId/import-url', 'POST W/brand-voice/avatars/:avatarId/samples', 'POST W/brand-voice/avatars/:avatarId/examples',
        'POST W/brand-voice/avatars/:avatarId/upload', 'DELETE W/brand-voice/avatars/:avatarId/upload/:uploadId']],
      ['test', 'Test an avatar', 'do', ['POST W/brand-voice/avatars/:avatarId/test'], 'avatarTest'],
    ] },
  { key: 'search-console', name: 'Sites and Search Console', area: 'data', pages: ['/workspace/[n]/sites', '/settings/integrations'],
    actions: [
      ['connect', 'Connect Google Search Console', 'do', ['GET W/sites/gsc/auth-url']],
      ['disconnect', 'Disconnect Search Console', 'do', ['DELETE W/sites/gsc/disconnect', 'PATCH W/sites/gsc/persist-data']],
      ['add-site', 'Add a site', 'do', ['POST W/sites']],
      ['delete-site', 'Delete a site', 'do', ['DELETE W/sites/:siteId']],
      ['refresh', 'Refresh a site', 'do', ['POST W/sites/:siteId/refresh']],
      ['overview', 'Look at the numbers', 'see', ['GET W/sites/:siteId/overview', 'GET W/sites/:siteId/declining', 'GET W/sites/:siteId/top-pages', 'GET W/sites/:siteId/striking-distance']],
    ] },
  { key: 'google-analytics', name: 'Google Analytics', area: 'data', pages: [],
    actions: [
      ['connect', 'Connect Google Analytics', 'do', ['GET W/sites/ga4/auth-url', 'PUT W/sites/:siteId/ga4']],
      ['disconnect', 'Disconnect Google Analytics', 'do', ['DELETE W/sites/ga4/disconnect', 'DELETE W/sites/:siteId/ga4']],
      ['overview', 'Look at the numbers', 'see', ['GET W/sites/:siteId/ga4/overview', 'GET W/sites/:siteId/ga4/ai-traffic', 'GET W/sites/:siteId/ga4/landing-pages']],
    ] },
  { key: 'bing', name: 'Bing Webmaster', area: 'data', pages: [],
    actions: [
      ['connect', 'Connect Bing', 'do', ['GET W/sites/bing/auth-url', 'PUT W/sites/bing/connection', 'PUT W/sites/:siteId/bing']],
      ['disconnect', 'Disconnect Bing', 'do', ['DELETE W/sites/bing/connection', 'DELETE W/sites/:siteId/bing']],
      ['overview', 'Look at the numbers', 'see', ['GET W/sites/:siteId/bing/overview', 'GET W/sites/:siteId/bing/queries', 'GET W/sites/:siteId/bing/pages', 'GET W/sites/:siteId/bing/crawl']],
    ] },
  { key: 'indexnow', name: 'IndexNow', area: 'data', pages: [],
    actions: [
      ['setup', 'Set up IndexNow', 'do', ['POST W/sites/:siteId/indexnow/setup', 'POST W/sites/:siteId/indexnow/verify', 'PATCH W/sites/:siteId/indexnow', 'DELETE W/sites/:siteId/indexnow']],
      ['submit', 'Submit pages', 'do', ['POST W/sites/:siteId/indexnow/submit']],
    ] },
  { key: 'sitemap', name: 'Sitemap crawler', area: 'data', pages: ['/workspace/[n]/sitemap', '/workspace/[n]/sitemap/[id]'],
    actions: [
      ['add', 'Add a sitemap', 'do', ['POST W/sitemaps']],
      ['crawl', 'Crawl again', 'do', ['POST W/sitemaps/:sitemapId/crawl']],
      ['change', 'Change or delete a sitemap', 'do', ['PATCH W/sitemaps/:sitemapId', 'DELETE W/sitemaps/:sitemapId']],
      ['pages', 'Look at pages and changes', 'see', ['GET W/sitemaps/:sitemapId/pages', 'GET W/sitemaps/:sitemapId/compare']],
      ['export', 'Download the sitemap', 'do', ['GET W/sitemaps/:sitemapId/export']],
    ] },
  { key: 'publish', name: 'Publish', area: 'publish', pages: ['/workspace/[n]/publish', '/workspace/[n]/publish/connections'],
    actions: [
      ['connect', 'Connect a website', 'do', ['POST W/publish/connections', 'POST W/publish/connections/wordpress/authorize', 'GET W/publish/connections/oauth/:provider/auth-url']],
      ['connection', 'Change, test or delete a connection', 'do', ['PATCH W/publish/connections/:connectionId', 'PUT W/publish/connections/:connectionId/credentials',
        'POST W/publish/connections/:connectionId/test', 'DELETE W/publish/connections/:connectionId']],
      ['publish', 'Publish an article', 'do', ['POST W/publish/jobs']],
      ['job', 'Stop or retry publishing', 'do', ['POST W/publish/jobs/:jobId/cancel', 'POST W/publish/jobs/:jobId/retry']],
      ['record', 'Refresh or remove a published article', 'do', ['POST W/publish/records/:recordId/refresh', 'DELETE W/publish/records/:recordId']],
    ] },
  { key: 'client-reports', name: 'Client Reports', area: 'report',
    pages: ['/workspace/[n]/performance-cards', '/workspace/[n]/performance-cards/[id]', '/workspace/[n]/performance-cards/templates/[id]'],
    actions: [
      ['generate', 'Make a monthly report', 'do', ['POST W/reports/generate']],
      ['open', 'Open a report', 'see', ['GET W/reports/:period', 'GET W/reports/:period/preview', 'GET W/report-designs/:designId']],
      ['create', 'Create a report design', 'do', ['POST W/report-designs', 'POST W/report-designs/:designId/duplicate', 'POST W/report-templates/:templateId/apply']],
      ['edit', 'Edit a report (automatic saves)', 'do', ['PATCH W/report-designs/:designId', 'PUT W/report-designs/:designId/notes/:period', 'PUT W/reports/:period/manual-values',
        'POST W/report-designs/:designId/update-from-template', 'POST W/report-designs/:designId/undo-template-update', 'POST W/report-designs/:designId/revert']],
      ['delete', 'Delete a report design', 'do', ['DELETE W/report-designs/:designId']],
      ['publish', 'Publish a report', 'do', ['POST W/report-designs/:designId/publish', 'POST W/report-designs/:designId/unpublish']],
      ['share', 'Share a report by link', 'do', ['POST W/reports/:period/share', 'DELETE W/reports/:period/share', 'POST W/report-designs/:designId/share', 'PATCH W/report-designs/:designId/share',
        'DELETE W/report-designs/:designId/share', 'POST W/report-designs/:designId/share/restore']],
      ['download', 'Download as PDF or PNG', 'do', ['GET W/reports/:period/pdf', 'GET W/reports/:period/png']],
      ['template', 'Save or change a template', 'do', ['POST W/report-templates', 'PATCH W/report-templates/:templateId', 'DELETE W/report-templates/:templateId']],
      ['upload', 'Add images or import a file', 'do', ['POST W/report-assets', 'POST W/report-assets/figma', 'POST W/report-assets/import/pdf', 'POST W/report-assets/import/docx']],
      ['assets', 'Tidy up images', 'do', ['PATCH W/report-assets/:assetId', 'DELETE W/report-assets/:assetId', 'POST W/report-assets/folders', 'PATCH W/report-assets/folders/:folderId', 'DELETE W/report-assets/folders/:folderId']],
      ['email', 'Send reports by email', 'do', ['PUT W/report-email', 'POST W/report-email/contacts', 'DELETE W/report-email/contacts/:email', 'POST W/report-email/deliveries/:period/approve',
        'POST W/report-email/deliveries/:period/pause', 'POST W/report-email/deliveries/:period/resume', 'POST W/report-email/deliveries/:period/recipients/resend']],
    ] },
  { key: 'client-dashboards', name: 'Client Dashboards', area: 'report', plan: 'paid',
    pages: ['/workspace/[n]/client-dashboards', '/workspace/[n]/client-dashboards/[id]', '/workspace/[n]/client-dashboards/[id]/edit'],
    actions: [
      ['create', 'Create a dashboard', 'do', ['POST W/client-dashboards', 'POST D/duplicate', 'POST D/restore']],
      ['open', 'Open a dashboard', 'see', ['GET D']],
      ['edit', 'Edit a dashboard (automatic saves)', 'do', ['PATCH D', 'POST D/discard']],
      ['delete', 'Delete a dashboard', 'do', ['DELETE D']],
      ['publish', 'Publish a dashboard', 'do', ['POST D/publish']],
      ['share', 'Share a dashboard by link', 'do', ['POST D/share', 'PATCH D/share', 'DELETE D/share', 'POST D/share/restore', 'POST D/share/rotate']],
      ['email', 'Send a dashboard by email', 'do', ['PATCH D/mail', 'POST D/mail/preview', 'POST D/mail/test', 'POST D/mail/people', 'DELETE D/mail/people/:personId']],
    ] },
  { key: 'ai-audits', name: 'AI Audits', area: 'report', pages: ['/workspace/[n]/ai-audits'],
    actions: [
      ['run', 'Run an audit', 'do', ['POST V/audits', 'POST V/audits/batch', 'POST V/leads/:leadId/run'], 'visibilityAudit'],
      ['questions', 'Preview the questions', 'do', ['POST V/questions/preview']],
      ['edit', 'Edit an audit', 'do', ['PUT V/audits/:auditId/edits']],
      ['share', 'Make a link or a PDF', 'do', ['POST V/audits/:auditId/link', 'GET V/audits/:auditId/pdf']],
      ['page', 'Set up the audit page', 'do', ['PUT V/page', 'POST V/page/webhook/secret', 'POST V/page/webhook/test', 'POST V/page/webhook/deliveries/:deliveryId/retry']],
      ['lead', 'Open a lead', 'see', ['GET V/leads/:leadId']],
      ['lead-change', 'Change, delete or download leads', 'do', ['PUT V/leads/:leadId', 'DELETE V/leads/:leadId', 'GET V/leads/export']],
      ['convert', 'Turn a lead into a client', 'do', ['POST V/leads/:leadId/convert']],
    ] },
  { key: 'white-label', name: 'White label', area: 'team', plan: 'agency', pages: ['/settings/branding', '/settings/domains', '/settings/emails'],
    actions: [
      ['brand', 'Change the brand', 'do', ['PUT O/brand', 'POST O/brand/logo']],
      ['domain', 'Change a domain', 'do', ['POST O/domains', 'POST O/domains/:domainId/verify', 'PUT O/domains/:domainId/primary', 'DELETE O/domains/:domainId']],
      ['email-domain', 'Change the sender domain', 'do', ['PUT O/email-domain', 'POST O/email-domain/verify', 'DELETE O/email-domain']],
      ['email-template', 'Change an email template', 'do', ['PUT O/email-templates/:triggerId', 'DELETE O/email-templates/:triggerId', 'POST O/email-templates/:triggerId/preview', 'POST O/email-templates/:triggerId/test']],
    ] },
  { key: 'clients', name: 'Clients and client billing', area: 'team', plan: 'agency', pages: ['/settings/clients', '/settings/billing/connect'],
    actions: [
      ['console', 'Open the client list', 'see', ['GET O/console/overview', 'GET O/console/roster']],
      ['detach', 'Detach a client', 'do', ['POST O/console/clients/:workspaceId/detach']],
      ['connect', 'Connect Stripe for client payments', 'do', ['POST O/connect/onboard', 'POST O/connect/disconnect']],
      ['plans', 'Change client plans', 'do', ['POST O/agency-plans', 'PUT O/agency-plans/:planId', 'DELETE O/agency-plans/:planId']],
    ] },
  { key: 'team', name: 'Team', area: 'team', pages: ['/settings/members', '/settings/activity'],
    actions: [
      ['invite', 'Invite a person', 'do', ['POST O/members', 'POST O/invites/:inviteId/resend', 'DELETE O/invites/:inviteId', 'POST /api/workspaces/:workspaceId/members']],
      ['access', 'Change or remove access', 'do', ['PUT O/members/:memberId/role', 'PUT O/members/:memberId/scope', 'PUT O/members/:memberId/workspaces', 'DELETE O/members/:memberId', 'DELETE /api/workspaces/:workspaceId/members/:memberId']],
      ['accept', 'Answer an invitation', 'do', ['POST /api/invites/accept', 'POST /api/invites/mine/:inviteId/accept', 'POST /api/invites/mine/:inviteId/decline']],
      ['leave', 'Leave or hand over an organization', 'do', ['POST O/leave', 'POST O/transfer-ownership']],
      ['activity', 'Look at the activity log', 'see', ['GET O/audit-log']],
    ] },
  { key: 'workspaces', name: 'Workspaces and organizations', area: 'team', pages: ['/workspace', '/workspace/[n]', '/settings/workspaces'],
    actions: [
      ['create', 'Create a workspace', 'do', ['POST /api/workspaces']],
      ['change', 'Change, move or delete a workspace', 'do', ['PUT /api/workspaces/:workspaceId', 'PUT /api/workspaces/:workspaceId/move', 'DELETE /api/workspaces/:workspaceId']],
      ['switch', 'Switch the workspace', 'see', ['PUT /api/workspaces/:workspaceId/activate']],
      ['organization', 'Create, change or delete an organization', 'do', ['POST /api/organizations', 'PUT /api/organizations/:orgId', 'DELETE /api/organizations/:orgId']],
    ] },
  { key: 'data-export', name: 'Export and erase data', area: 'team', pages: [],
    actions: [
      ['export', 'Export data', 'do', ['GET W/export', 'GET O/export']],
      ['erase', 'Erase data', 'do', ['DELETE W/erase', 'DELETE O/erase']],
    ] },
  { key: 'billing', name: 'Plans and billing', area: 'money', pages: ['/settings/billing', '/settings/billing/plans', '/settings/billing/history'],
    actions: [
      ['checkout', 'Start checkout', 'do', ['POST /api/billing/checkout']],
      ['change-plan', 'Change the plan', 'do', ['POST /api/billing/change-plan', 'POST /api/billing/end-trial', 'POST /api/billing/revoke-schedule']],
      ['add-ons', 'Change extra seats or clients', 'do', ['POST /api/billing/extra-seats', 'POST /api/billing/extra-clients']],
      ['portal', 'Open the card and invoice page', 'do', ['POST /api/billing/customer-portal']],
      ['cancel-look', 'Look at the cancel page', 'see', ['GET /api/billing/cancel-preview', 'GET /api/billing/refund-preview']],
      ['cancel', 'Cancel the plan', 'do', ['POST /api/billing/cancel']],
      ['reactivate', 'Keep the plan after all', 'do', ['POST /api/billing/reactivate']],
    ] },
  { key: 'credits', name: 'Credits', area: 'money', pages: ['/settings/credits', '/settings/billing/usage'],
    actions: [
      ['buy', 'Buy a credit pack', 'do', ['POST /api/billing/credit-packs/checkout', 'POST /api/billing/request-topup']],
      ['usage', 'Look at credit use', 'see', ['GET /api/org/credits/history', 'GET O/usage/by-workspace']],
    ] },
  { key: 'account', name: 'Account', area: 'account', pages: ['/settings', '/settings/security', '/settings/notifications', '/onboarding'],
    actions: [
      ['code', 'Ask for a sign-up code', 'do', ['POST /api/auth/send-verification-code', 'POST /api/auth/resend-verification']],
      ['sign-up', 'Create an account by email', 'do', ['POST /api/auth/email-signup']],
      ['sign-in', 'Sign in by email', 'do', ['POST /api/auth/email-login']],
      ['google', 'Sign up or in with Google', 'do', ['POST /api/auth/google-auth']],
      ['onboarding', 'Answer the welcome questions', 'do', ['POST /api/users/onboarding']],
      ['profile', 'Change the profile', 'do', ['PUT /api/users/profile', 'POST /api/users/accounts/:provider/connect', 'DELETE /api/users/accounts/:provider']],
      ['password', 'Reset or change the password', 'do', ['POST /api/auth/forgot-password', 'POST /api/auth/reset-password', 'POST /api/users/change-password']],
      ['sessions', 'End a session', 'do', ['DELETE /api/users/sessions/:sessionId']],
      ['delete', 'Delete the account', 'do', ['DELETE /api/users/me', 'POST /api/users/me/cancel-deletion']],
    ] },
  { key: 'free-tools', name: 'Free tools', area: 'public', pages: ['/tools', '/tools/*'],
    actions: [['check', 'Check live pages', 'do', ['POST /api/public/tools/pages', 'POST /api/public/tools/status', 'POST /api/public/tools/site', 'POST /api/public/tools/sitemap']]] },
  { key: 'newsletter', name: 'Newsletter', area: 'public', pages: ['/newsletter', '/newsletter/archive', '/newsletter/issues/[id]'],
    actions: [
      ['subscribe', 'Subscribe', 'do', ['POST /api/public/newsletter/subscribe']],
      ['confirm', 'Confirm the subscription', 'do', ['POST /api/public/newsletter/confirm']],
    ] },
  { key: 'support', name: 'Help and contact', area: 'public', pages: ['/help', '/contact'],
    actions: [
      ['feedback', 'Send feedback', 'do', ['POST /api/feedback']],
      ['contact', 'Send a message', 'do', ['POST /api/contact', 'POST /api/public/contact']],
    ] },
];

const NOT_A_FEATURE_LIST = {
  auto: { reason: 'The page asks on its own, again and again or while a person types. Nobody pressed anything.', routes: [
    'GET T/scan', 'GET M/scan', 'GET W/search-clusters/:runId', 'GET W/publish/jobs/:jobId', 'GET C/sync', 'GET C/review-status',
    'POST C/score-terms', 'POST C/readability-check', 'POST C/ai/autocomplete', 'POST C/ai/rehost-image', 'POST C/ai/run-outcome', 'POST C/ai/run-state',
    'POST C/ai/run-lock', 'GET C/ai/run-status', 'GET C/ai/engine-content', 'POST D/data', 'POST W/client-dashboards/preview-data',
    'GET /api/notifications', 'POST /api/notifications/seen', 'POST /api/billing/billing-contact-notice/seen'] },
  load: { reason: 'Fills a page, a menu or a form. The page view and the action after it are counted.', routes: [
    'GET T', 'GET T/monitors', 'GET M', 'GET W/keywords/history', 'GET W/keywords/countries', 'GET W/search-clusters/meta', 'GET W/search-clusters',
    'GET W/brand-voice', 'GET W/brand-voice/rate-limit', 'GET W/brand-voice/voices', 'GET W/brand-voice/pro-voices', 'GET W/brand-voice/avatars', 'GET W/brand-voice/avatars/:avatarId',
    'GET W/sites/gsc/properties', 'GET W/sites/gsc/status', 'GET W/sites', 'GET W/sites/:siteId', 'GET W/sites/ga4/status', 'GET W/sites/ga4/properties', 'GET W/sites/:siteId/ga4',
    'GET W/sites/bing/status', 'GET W/sites/bing/sites', 'GET W/sites/:siteId/bing', 'GET W/sites/:siteId/bing/quota', 'GET W/sites/:siteId/indexnow', 'GET W/sites/:siteId/indexnow/submissions',
    'GET W/sitemaps', 'GET W/sitemaps/:sitemapId', 'GET W/publish/providers', 'GET W/publish/connections', 'GET W/publish/connections/:connectionId',
    'GET W/publish/connections/:connectionId/destinations', 'GET W/publish/records', 'GET W/publish/content/:contentNumber', 'GET W/publish/jobs',
    'GET W/ai-visits', 'GET W/ai-visits/catalog', 'GET W/client-dashboards', 'GET W/client-dashboards/catalog', 'GET D/mail',
    'GET /api/workspace', 'GET /api/workspace/skills', 'GET W/content', 'GET C/benchmark', 'GET W/site/bot-access', 'GET C/available-links',
    'GET W/reports', 'GET W/report-pdf-status', 'GET W/report-designs', 'GET W/report-designs/:designId/share', 'GET W/report-assets', 'GET W/report-assets/folders',
    'GET W/report-templates', 'GET W/report-templates/:templateId', 'GET W/report-email', 'GET C/ai/voice', 'GET C/ai/thread', 'GET C/ai/threads',
    'GET C/plan', 'GET C/plan/approvable', 'GET C/plan/history', 'GET C/plan/estimate', 'GET C/context/list', 'GET C/context/read',
    'GET /api/workspaces', 'GET /api/workspaces/:workspaceId/content-summary', 'GET /api/workspaces/:workspaceId/members',
    'GET V/overview', 'GET V/page/webhook/deliveries', 'GET V/leads', 'GET V/leads/:leadId/convert',
    'GET /api/org/roles', 'GET /api/org/feature-flags', 'GET /api/org/tier-info', 'GET /api/org/credits', 'GET O/members', 'GET O/brand', 'GET O/domains', 'GET O/email-domain',
    'GET O/email-templates', 'GET O/connect/status', 'GET O/agency-plans', 'GET /api/organizations', 'GET /api/organizations/:orgId',
    'GET /api/users/sessions', 'GET /api/billing/prices', 'GET /api/billing/subscription', 'GET /api/billing/invoices', 'GET /api/billing/credit-packs',
    'GET /api/invites/lookup', 'GET /api/invites/mine', 'GET /api/public/tools/status', 'GET /api/public/newsletter/info', 'GET /api/public/newsletter/archive', 'GET /api/public/newsletter/issues/:slug'] },
  session: { reason: 'Keeps a person signed in or checks a code between two steps.', routes: [
    'POST /api/auth/refresh-token', 'POST /api/auth/verify-email', 'POST /api/auth/verify-reset-code', 'GET /api/auth/validate-reset-token', 'POST /api/auth/logout', 'GET /api/auth/verify', 'GET /api/auth/profile'] },
  client: { reason: 'Used by clients of our customers or by people with a private link. Rule 4: never counted.', routes: [
    'GET /api/public/reports/:token', 'GET /api/public/reports/:token/meta', 'GET /api/public/reports/:token/pdf', 'GET /api/public/report-email/unsubscribe/:token', 'POST /api/public/report-email/unsubscribe/:token',
    'GET /api/public/dashboards/:token', 'GET /api/public/dashboards/:token/meta', 'GET /api/public/dashboards/:token/data',
    'GET /api/public/visibility-audits/stop/:token', 'POST /api/public/visibility-audits/stop/:token', 'GET /api/public/visibility-audits/pages/:slug', 'POST /api/public/visibility-audits/pages/:slug/challenge',
    'POST /api/public/visibility-audits/pages/:slug/track', 'POST /api/public/visibility-audits/pages/:slug/start', 'GET /api/public/visibility-audits/runs/:token', 'POST /api/public/visibility-audits/runs/:token/value',
    'GET /api/public/visibility-audits/reports/:token', 'GET /api/public/visibility-audits/reports/:token/meta', 'GET /api/public/visibility-audits/reports/:token/answers', 'GET /api/public/visibility-audits/reports/:token/pdf',
    'POST /api/public/visibility-audits/reports/:token/event', 'POST /api/public/visibility-audits/reports/:token/remove',
    'GET /api/tenant/brand', 'GET /api/tenant/resolve', 'GET /api/tenant/checkout-context', 'POST /api/tenant/checkout',
    'GET /api/public/newsletter/unsubscribe/info', 'GET /api/public/newsletter/unsubscribe', 'POST /api/public/newsletter/unsubscribe', 'POST /api/public/newsletter/resubscribe', 'GET /api/public/newsletter/view/:sendId'] },
  machine: { reason: 'Called by other computers: Stripe, Google, Bing, a mail service, a web server or our own engine.', routes: [
    'POST /api/billing/webhooks', 'POST /api/billing/connect-webhooks', 'GET /api/gsc/callback', 'GET /api/bing/callback', 'GET /api/gsc/state-origin', 'POST /api/gsc/hop', 'GET /health',
    'POST /api/publish/oauth/callback', 'POST /api/publish/wordpress/callback', 'POST /api/public/newsletter/webhooks/brevo/:key',
    'POST /api/public/ai-visits/collect', 'POST /api/public/ai-visits/b', 'GET /api/public/ai-visits/t.js', 'GET /api/public/ai-visits/patterns',
    'GET /api/internal/cfs/:workspaceNumber/:contentNumber/list', 'GET /api/internal/cfs/:workspaceNumber/:contentNumber/read', 'GET /api/internal/cfs/:workspaceNumber/:contentNumber/grep',
    'POST /api/internal/cfs/:workspaceNumber/:contentNumber/verify', 'PATCH /api/internal/cfs/:workspaceNumber/:contentNumber/write', 'POST /api/internal/cfs/:workspaceNumber/:contentNumber/conformance', 'GET /api/internal/skills'] },
  files: { reason: 'Pictures, a mail pixel or a counted link inside a page or a mail.', routes: [
    'GET /api/b2-image/*', '_ALL /api/b2-image/*', 'GET /api/public/report-assets/:assetId', 'GET /api/public/site-icons/:key', 'GET /api/public/newsletter/o/:sendId/:sig.gif', 'GET /api/public/newsletter/c/:sendId'] },
  tracking: { reason: 'The tracking itself.', routes: ['POST /api/observe', 'POST /api/track'] },
};
// The only prefix rule: everything of our own staff. A new admin route needs no entry.
const NOT_A_FEATURE_PREFIX = { '/api/admin/': 'Our own staff. Never counted.' };

const FEATURES = Object.freeze(FEATURE_LIST.map((f) => Object.freeze({
  key: f.key,
  name: f.name,
  area: f.area,
  plan: f.plan || 'all',
  pages: Object.freeze([...f.pages]),
  actions: Object.freeze(f.actions.map(([key, label, kind, routes, credits]) => Object.freeze({
    key, label, kind, routes: Object.freeze(routes.map(full)), credits: credits || null,
  }))),
})));

const NOT_A_FEATURE = Object.freeze(Object.fromEntries(Object.entries(NOT_A_FEATURE_LIST)
  .map(([group, g]) => [group, Object.freeze({ reason: g.reason, routes: Object.freeze(g.routes.map(full)) })])));

const byKey = new Map(FEATURES.map((f) => [f.key, f]));
const featureOf = (key) => byKey.get(key) || null;

// ─── Route to action ─────────────────────────────────────────────

const byRoute = new Map();
for (const f of FEATURES) {
  for (const a of f.actions) {
    for (const route of a.routes) byRoute.set(route, Object.freeze({ f: f.key, a: a.key, kind: a.kind }));
  }
}

/** A path as Express knows it, without a slash at the end. */
const clean = (path) => (path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path);

/**
 * @param {string} method  GET, POST, ...
 * @param {string} pattern mount path plus route path, as written in the router
 * @returns {{ f: string, a: string, kind: 'do'|'see' } | null}
 */
function routeAction(method, pattern) {
  return byRoute.get(`${method} ${clean(pattern)}`) || null;
}

const bySuffix = new Map();
const toRegExp = (pattern) => new RegExp(`^${pattern.split('/').map((s) => (s.startsWith(':') ? '[^/]+' : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/')}/?$`, 'i');

/**
 * The same, when Express has already forgotten the mount path: a handler that
 * called next(err) leaves req.baseUrl empty. Takes the entries with this
 * method and route path and uses the one that fits the address.
 */
function routeActionByUrl(method, routePath, url) {
  const key = `${method} ${routePath}`;
  let list = bySuffix.get(key);
  if (!list) {
    const end = clean(routePath);
    list = [...byRoute].filter(([route]) => route.startsWith(`${method} `) && (end === '/' || route.endsWith(end)))
      .map(([route, action]) => ({ re: toRegExp(route.slice(method.length + 1)), action }));
    if (bySuffix.size < 2000) bySuffix.set(key, list);
  }
  const path = String(url || '').split(/[?#]/)[0];
  const hit = list.find((x) => x.re.test(path));
  return hit ? hit.action : null;
}

// ─── Page to feature ─────────────────────────────────────────────

const byPage = new Map();
const byPagePrefix = [];
for (const f of FEATURES) {
  for (const page of f.pages) {
    if (page.endsWith('/*')) byPagePrefix.push([page.slice(0, -1), f.key]);
    else byPage.set(page, f.key);
  }
}

/** The feature a page pattern belongs to, or null. '/tools/*' covers everything below it. */
function pageFeature(pattern) {
  const hit = byPage.get(pattern);
  if (hit) return hit;
  for (const [start, key] of byPagePrefix) if (String(pattern).startsWith(start)) return key;
  return null;
}

module.exports = { FEATURES, NOT_A_FEATURE, NOT_A_FEATURE_PREFIX, featureOf, routeAction, routeActionByUrl, pageFeature };
