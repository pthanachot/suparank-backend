const FeatureFlag = require('../models/FeatureFlag');

// SOURCE OF TRUTH — synced to database on every server startup.
const FLAGS = [
  // ════════════════════════════════════════════════════════════════
  // IMPLEMENTED FEATURES
  // Each flag has conditions with tierLimitKey referencing TierConfig fields.
  // ════════════════════════════════════════════════════════════════

  {
    key: 'workspace',
    displayName: 'Workspaces',
    description: 'Create and manage workspaces.',
    enabled: true,
    implemented: true,
    conditions: {
      // Tier limit: free=1, standard=2, pro=5, agency=10.
      custom: { tierLimitKey: 'maxWorkspaces' },
    },
  },
  {
    key: 'content',
    displayName: 'Content Editor',
    description: 'Create, edit, and manage content articles.',
    enabled: true,
    implemented: true,
    conditions: {
      // Tier limit: free=3 lifetime, standard=20/mo, pro=50/mo, agency=unlimited.
      custom: { tierLimitKey: 'maxArticlesPerMonth' },
    },
  },
  {
    key: 'analysis',
    displayName: 'SEO Analysis',
    description: 'Run SEO analysis, audits, and view benchmark results.',
    enabled: true,
    implemented: true,
    conditions: {
      minimumPlan: null,
      // Tier limit: free=5 lifetime, standard=50/mo, pro=200/mo, agency=1000/mo.
      custom: { tierLimitKey: 'maxAuditsPerMonth' },
    },
  },
  {
    key: 'aiChat',
    displayName: 'AI Writing Agent',
    description: 'AI-powered chat, agent writing, and image generation.',
    enabled: true,
    implemented: true,
    conditions: {
      minimumPlan: null,
      maxUsagePerDay: null,
      // Consumes credits. 1 credit per 50 words generated.
      custom: {
        tierLimitKey: 'creditsPerMonth',
        creditsPerUnit: 1,
        unitDescription: '50 words',
      },
    },
  },
  {
    key: 'brandVoice',
    displayName: 'Custom Voice',
    description: 'Your own voices, pro voices and writers.',
    enabled: true,
    implemented: true,
    conditions: {
      // Tier limit: free=1, standard=1, pro=5, agency=unlimited.
      // Limit counts across ALL workspaces in the organization.
      custom: { tierLimitKey: 'maxBrandVoices' },
    },
  },
  {
    key: 'billing',
    displayName: 'Billing',
    description: 'Subscription management, checkout, and invoice history.',
    enabled: true,
    implemented: true,
    conditions: {
      allowedRoles: ['owner'],
      // No tier gating — all plans can access billing page.
    },
  },
  {
    key: 'aiTracker',
    displayName: 'AI Tracker',
    description: 'Monitor AI search engine visibility and competitor mentions.',
    enabled: true,
    implemented: true,
    conditions: {
      minimumPlan: null,
      // Tier limits: prompts, platforms, refresh interval.
      custom: {
        tierLimitKey: 'maxAiTrackerPromptsPerMonth',
        // Additional limits checked from TierConfig:
        //   maxAiTrackerPlatforms — number of LLM platforms per monitor
        //   aiTrackerRefreshInterval — 'weekly' or 'daily'
      },
    },
  },
  {
    // aiv/SPEC.md D2/D3: every plan. Agency clients read it (permission row
    // aiVisits:read includes the client role); owners and admins manage it.
    key: 'aiVisits',
    displayName: 'AI Visits',
    description: 'See which AI platforms visit your websites, which pages they read, and how many people AI sends you.',
    enabled: true,
    implemented: true,
    conditions: {
      minimumPlan: null,
      // Tier limits: maxAiVisitSites (tracked sites per org: free=1, standard=3,
      // pro=10, agency=unlimited) and aiVisitsDailyEventCap (events per tracked
      // site per UTC day).
      custom: { tierLimitKey: 'maxAiVisitSites' },
    },
  },
  {
    // Client Dashboard: a live page per client behind one link. For paid plans,
    // but no minimumPlan on purpose: it would close every route after a
    // downgrade, also list, delete and "turn the link off". The plan is
    // checked per route (middleware/requirePaidPlan) and for each open of the
    // link (services/dashboards/publicView). Off also takes the links offline.
    key: 'clientDashboards',
    displayName: 'Client Dashboard',
    description: 'Build a live page with AI search and SEO numbers for each client, in your brand, behind one link.',
    enabled: true,
    implemented: true,
    conditions: { minimumPlan: null, custom: {} },
  },
  {
    // AI Audits (aud/SPEC.md D1, D2): org-level, for owners and full-access
    // admins (resolveOrgWithAccess in the controller). No minimumPlan on
    // purpose: on org routes that check reads the CALLER's personal org, not
    // :orgId. The plan is enforced in services/visibilityAudit (allowance and
    // planOf). Off or not implemented also takes the public pages offline.
    key: 'visibilityAudit',
    displayName: 'AI Audits',
    description: 'Show prospects how often AI names their business, and turn the report into a new client.',
    enabled: true,
    implemented: true,
    conditions: {
      minimumPlan: null,
      // Tier limit: free=1 lifetime, standard=5/mo, pro=25/mo, agency=100/mo.
      custom: { tierLimitKey: 'maxVisibilityAuditsPerMonth' },
    },
  },
  {
    key: 'keywords',
    displayName: 'Keyword Research',
    description: 'Search keywords, view SERP details, and manage research history.',
    enabled: true,
    implemented: true,
    conditions: {
      minimumPlan: null,
      // Tier limit: free=50 lifetime, standard=1000/mo, pro=5000/mo, agency=25000/mo.
      custom: { tierLimitKey: 'maxKeywordLookupsPerMonth' },
    },
  },
  {
    key: 'members',
    displayName: 'Organization Members',
    description: 'Invite and manage organization members with role-based access.',
    enabled: true,
    implemented: true,
    conditions: {
      // Tier limit: free=1 seat, standard=2, pro=5 (+$10/seat), agency=15 (+$10/seat).
      custom: { tierLimitKey: 'maxSeats' },
    },
  },

  // ════════════════════════════════════════════════════════════════
  // NOT YET IMPLEMENTED — placeholder flags
  //
  // enabled: true so the flag is returned to the frontend.
  // implemented: false so middleware returns "Feature coming soon"
  // and frontend can show "Coming Soon" badge.
  // ════════════════════════════════════════════════════════════════

  {
    key: 'sites',
    displayName: 'Sites / GSC',
    description: 'Connect sites to Google Search Console for performance data.',
    enabled: true,
    implemented: true,
    conditions: {
      // Tier limit: free=1, standard=3, pro=10, agency=unlimited.
      custom: { tierLimitKey: 'maxSites' },
    },
  },
  {
    key: 'sitemap',
    displayName: 'Sitemap Crawler',
    description: 'Crawl your website to discover pages and generate sitemap.xml.',
    enabled: true,
    implemented: true,
    conditions: {
      custom: { tierLimitKey: 'maxSitemaps' },
    },
  },
  {
    // pub/SPEC.md D4: every plan. No tier limit in v1 (10 connections per
    // workspace is a constant in services/publish/connectionService.js).
    key: 'publish',
    displayName: 'Publish',
    description: 'Publish articles to WordPress, Webflow, Shopify, HubSpot and Wix, and record the live URL.',
    enabled: true,
    implemented: true,
    conditions: {
      custom: {},
    },
  },
  {
    key: 'statFormulaBreakdown',
    displayName: 'Stat Formula Breakdown',
    description: 'Show calculation formulas and breakdowns when clicking stat card info icons.',
    enabled: true,
    implemented: true,
    conditions: {
      custom: {},
    },
  },
  {
    key: 'performanceCards',
    displayName: 'Performance Cards',
    description: 'View and export content performance reports.',
    enabled: true,
    implemented: false,
    conditions: {
      custom: {},
    },
  },
  {
    key: 'credits',
    displayName: 'Credits',
    description: 'Credit system for AI generation. 1 credit = 50 words.',
    enabled: true,
    implemented: false,
    conditions: {
      // Tier limit: free=300 lifetime, standard=3000/mo, pro=8000/mo, agency=25000/mo.
      custom: { tierLimitKey: 'creditsPerMonth' },
    },
  },
  {
    key: 'auditLog',
    displayName: 'Audit Log',
    description: 'Track member actions and changes within the organization.',
    enabled: true,
    implemented: false,
    conditions: {
      minimumPlan: 'professional',
      custom: {},
    },
  },
  {
    key: 'teamPages',
    displayName: 'Team Pages',
    description: 'Create and manage team groupings within the organization.',
    enabled: true,
    implemented: false,
    conditions: {
      minimumPlan: 'professional',
      custom: {},
    },
  },
  {
    key: 'apiAccess',
    displayName: 'API Access',
    description: 'Programmatic access to SupaRank features via REST API.',
    enabled: true,
    implemented: false,
    conditions: {
      minimumPlan: 'agency',
      custom: {},
    },
  },
  {
    // White-label branding (Phase 8 of the client-report work). LIVE: gates
    // the org brand-settings routes (orgRoutes) AND brand resolution
    // (brandService.getBrandForOrg) — flipping implemented:false de-brands
    // public reports/emails within the 5-minute flag caches, mirroring the
    // customDomains kill-switch semantics.
    //
    // Deliberately NO minimumPlan condition: the brand routes are
    // org-scoped (no workspace context), where requireFeature's plan check
    // would test the CALLER's personal org instead of :orgId. The
    // agency-tier entitlement is enforced in brandService
    // (isWhiteLabelEntitled → TierConfig custom.whiteLabel), which checks
    // the right org and fails closed.
    key: 'whiteLabel',
    displayName: 'White Label',
    description: 'Custom branding for reports and the platform.',
    enabled: true,
    implemented: true,
    conditions: {
      custom: {},
    },
  },
  {
    key: 'bulkExport',
    displayName: 'Bulk Export',
    description: 'Export multiple articles at once in various formats.',
    enabled: true,
    implemented: false,
    conditions: {
      minimumPlan: 'professional',
      custom: {},
    },
  },
  {
    // White-label tenant domains (Phases 8-10). Built and switched ON in code
    // (pricing launch S1, 2026-12-18). It opens ITSELF when its platform setup
    // is in place: services/featureReadiness.js gates the entry surfaces
    // (domain routes via requireFeature, the flag listing) on
    // CLOUDFLARE_API_TOKEN + CLOUDFLARE_ZONE_ID + CF_FALLBACK_ORIGIN and the
    // whiteLabel flag. Until then the listing marks the flag setupPending
    // (implemented: false): the frontend still SHOWS the Domains tab to the
    // owner and org admins on every plan (components/OrgTabNav.tsx
    // tabFlagOpen) and the page shows "not set up yet". The tab stays so an
    // agency that already has domains can still list and delete them if the
    // setup drops out after launch (those two routes are readiness 'manage').
    // To hide the tab until setup is done, make tabFlagOpen require
    // isImplemented. Runtime paths (host resolution, resolveBaseUrl) read
    // flagService.isFlagLive only, so an env var lost after launch never
    // de-tenants a live domain.
    //
    // OWNER SETUP ORDER (wl-fix D32):
    //   1) FRONTEND env: NEXT_PUBLIC_TENANT_DOMAINS_ENABLED=true (build-time,
    //      needs a redeploy, harmless while no domains are active) and
    //      TENANT_EDGE_SECRET equal to the header the Cloudflare Transform
    //      Rule sets (D9). Verify a tenant host end to end.
    //   2) BACKEND env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ZONE_ID,
    //      CF_FALLBACK_ORIGIN (admin health board, whiteLabelReadiness).
    //      Run scripts/migrateDomainIndexes.js --apply first.
    //   3) BREVO_API_KEY for verified sender domains (whiteLabelEmail).
    //   4) A live Stripe key + Connect for saasMode, then a pilot agency.
    // Backend env before frontend env would let domains activate while tenant
    // hosts still serve the un-tenanted platform UI.
    //
    // KILL: edit this file (implemented: false) and redeploy. A restart
    // clears all flag caches. Editing the FeatureFlag document directly in
    // Mongo also works but propagates in up to 5 minutes (two per-process TTL
    // caches) and is overwritten by the next deploy's config sync.
    //
    // While off: domain APIs return 404 'coming soon', host to org resolution
    // returns null (tenant hosts get the platform brand), and
    // resolveBaseUrl always uses FRONTEND_URL.
    key: 'customDomains',
    displayName: 'Custom Domains',
    description: 'Serve the app on your own domain with your branding (white-label).',
    enabled: true,
    implemented: true,
    conditions: {
      custom: {},
    },
  },
  {
    // White-label email (Phases 11-12). Switched ON (pricing launch S1):
    // tenant templates and the "Agency name <platform address>" sender need
    // nothing new. Verified sender DOMAINS wait for BREVO_API_KEY; that card
    // answers 503 "pending platform setup" until the key is set.
    // While off: email-domain + tenant-template APIs 404 'coming soon',
    // sender identity always resolves to the platform default, and tenant
    // template overrides are ignored (global/default chain still applies).
    key: 'whiteLabelEmail',
    displayName: 'White-label Email',
    description: 'Send client emails from your own domain with your templates.',
    enabled: true,
    implemented: true,
    conditions: {
      custom: {},
    },
  },
  {
    // SaaS mode (Phase 16, Stripe Connect). Built and switched ON in code
    // (pricing launch S1). It opens ITSELF when client billing is set up:
    // services/featureReadiness.js gates the entry surfaces (requireFeature on
    // the Connect / agency-plan / console routes, the flag listing, Connect
    // onboarding, the public tenant checkout) on a LIVE Stripe key,
    // STRIPE_WEBHOOK_SECRET, STRIPE_CONNECT_WEBHOOK_SECRET, customDomains open
    // and dataExport live. A test key never opens it in production (clients
    // would get access with test cards); SAAS_ALLOW_TEST_STRIPE=true outside
    // production is for local and staging rigs. Lifecycle crons and restore
    // keep reading flagService.isFlagLive only.
    //
    // The frontend has NO build-time env for SaaS mode. The SaaS UI follows
    // this flag at runtime (featureKey 'saasMode' plus the listing's
    // setupPending / FEATURE_NOT_READY). While setup is pending the Clients
    // tab still SHOWS for the owner and org admins on every plan
    // (OrgTabNav tabFlagOpen) with a "not set up yet" card; an agency that
    // already has a Connect account, plans or clients keeps its status,
    // disconnect, console and "Stop client billing" routes (readiness
    // 'manage'), while onboarding and plan create/update wait for readiness.
    // Before announcing it: Connect configured on the Stripe platform account
    // and a pilot agency run end to end.
    //
    // KILL: edit this file (implemented: false) and redeploy. A restart
    // clears all flag caches. Editing the FeatureFlag document directly in
    // Mongo also works but propagates in up to 5 minutes (two per-process TTL
    // caches) and is overwritten by the next deploy's config sync.
    //
    // While off: Stripe Connect onboarding + client-rebilling APIs return
    // 404 'coming soon', and no agency-managed subscriptions are created.
    //
    // PHASE 18 ORDER: `dataExport` is live with (and before) this flag. The
    // offboarding retention promise ("data retained 90 days for export") is
    // unfulfillable if the export routes still 404 when the first agency winds
    // down. `dataErasure` (the destructive tail) goes LAST and stays dark.
    key: 'saasMode',
    displayName: 'SaaS Mode',
    description: 'SaaS mode — agencies rebill their own clients via Stripe Connect.',
    enabled: true,
    implemented: true,
    conditions: {
      custom: {},
    },
  },
  {
    // Conversation Threads Phase 1 (CONVERSATION-THREADS-PLAN.md) — durable
    // AI conversation history in Mongo. Gates BOTH the /ai/thread(s) routes
    // (via rf) and the capture writes inside the chat/agent/side-channel
    // handlers (via flagService.isFlagLive — middleware can't gate those).
    // KILL: flip implemented:false here and redeploy — capture stops, the
    // history routes 404, and run behavior degrades to pre-threads exactly.
    // No plan gate: history is table-stakes, not an upsell.
    key: 'aiThreads',
    displayName: 'AI Conversation Threads',
    description: 'Durable AI chat history per document — survives reloads; groundwork for resume/new-conversation.',
    enabled: true,
    implemented: true,
    conditions: {},
  },
  {
    // Phase 18B — per-workspace / per-org data export (tar.gz) for offboarding +
    // GDPR portability. Switched ON (pricing launch S1); needs no env. No plan
    // gate (GDPR portability is universal); access is enforced per-route
    // (workspace read access / org owner-admin).
    key: 'dataExport',
    displayName: 'Data Export',
    description: 'Download a workspace or org as a tar.gz archive (content, reports, tracker history).',
    enabled: true,
    implemented: true,
    conditions: {},
  },
  {
    // Phase 18C — hard data erasure (client right-to-erasure / account closure) +
    // the automated retention purge of suspended agencies' client workspaces.
    // STAYS DARK at the pricing launch (S1); flip implemented:true to launch. Irreversible; the manual routes
    // enforce owner/admin + a name-match confirmation, and the AUTO-PURGE cron
    // gates on this flag AND saasMode. No plan gate (erasure is universal).
    //
    // ⚠ FLIPPING THIS LIVE IS RETROACTIVELY DESTRUCTIVE: every suspended org
    // whose purgeAt has ALREADY elapsed (accumulated while this flag was dark)
    // becomes purge-eligible at the next 03:45 UTC cron. The run is capped
    // (MAX_PURGES_PER_RUN) so the backlog drains over nights, but before
    // flipping, check `db.organizations.count({lifecycleStatus:'suspended',
    // purgeAt:{$lte:new Date()}})` and warn/export as needed.
    key: 'dataErasure',
    displayName: 'Data Erasure',
    description: 'Permanently delete a workspace or organization, and auto-purge suspended tenants past retention.',
    enabled: true,
    implemented: false,
    conditions: {},
  },
  {
    key: 'advancedAnalytics',
    displayName: 'Advanced Analytics',
    description: 'Advanced analytics dashboard with custom reporting.',
    enabled: true,
    implemented: false,
    conditions: {
      minimumPlan: 'professional',
      custom: {},
    },
  },
  {
    key: 'contentVersionHistory',
    displayName: 'Content Version History',
    description: 'View and restore previous versions of content articles.',
    enabled: true,
    implemented: false,
    conditions: {
      // Tier limit: free=7 days, standard=30 days, pro=90 days, agency=180 days.
      custom: { tierLimitKey: 'contentVersionHistoryDays' },
    },
  },
];

async function syncFeatureFlags() {
  let upserted = 0;
  let updated = 0;

  const configKeys = FLAGS.map((f) => f.key);

  for (const flag of FLAGS) {
    const result = await FeatureFlag.updateOne(
      { key: flag.key },
      { $set: flag },
      { upsert: true }
    );
    if (result.upsertedCount > 0) upserted++;
    else if (result.modifiedCount > 0) updated++;
  }

  // Remove flags no longer in config
  const removed = await FeatureFlag.deleteMany({ key: { $nin: configKeys } });

  console.log(`[syncFeatureFlags] ${upserted} created, ${updated} updated, ${removed.deletedCount} removed`);
}

module.exports = { syncFeatureFlags, FLAGS };
