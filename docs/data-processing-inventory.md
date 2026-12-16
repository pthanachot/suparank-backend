# Data Processing Inventory (Phase 18C)

A record of the personal / customer data SupaRank stores, where it lives, why we
hold it, and how it is deleted. It backs agency Data Processing Agreements (DPAs)
and GDPR Article 30 records-of-processing obligations. Keep it in sync with the
scoping map in `src/services/deletionService.js` — **any new collection that holds
tenant data must be added to both.**

Roles: for an agency reselling SupaRank to its own clients, the **agency is the
data controller** for its clients' content, SupaRank is a **processor**. For the
agency's own account data, SupaRank is the controller.

## Retention & deletion at a glance

| Path | Trigger | What is deleted | Timing | Gate |
|------|---------|-----------------|--------|------|
| Workspace delete | `DELETE /api/workspaces/:id` (org owner or full admin) | Shared workspace teardown (report links, schedules, pending deliveries, grants, invite references, client subscription) then the workspace and its data | Immediate | Live |
| Org delete | `DELETE /api/organizations/:orgId` (owner, non-personal org) | Shared org teardown (domains, sender domain, tenant templates, brand, invites, client billing) then the org | Immediate | Live |
| Account deletion | `DELETE /api/users/me` (paid plans: at period end) | The user, their memberships, and their personal org after the shared org teardown. Refused (409 `OWNS_ORGANIZATIONS`) while an owned org has other members, pending invites, an active custom domain or live client subscriptions | Immediate or period end | Live |
| Admin delete | `DELETE /api/admin/users/:userId`, `/organizations/:orgId` | Owned orgs (shared teardown + cascade). Content and workspaces the user made inside other orgs stay with those orgs | Immediate | Live (platform admins) |
| Client erasure | `DELETE /:workspaceNumber/erase` (org owner or full admin, name + password) | One workspace + all its scoped data + its stored files | Immediate | `dataErasure` |
| Org erasure | `DELETE /organizations/:orgId/erase` (owner, name + password; personal orgs included) | Entire org: all workspaces + org-scoped data + stored files + the org record | Immediate | `dataErasure` |
| Retention purge | Cron `runDuePurges` (suspended org, `purgeAt` elapsed) | The suspended agency's **client-provisioned** workspaces (stored files are kept: published articles may hotlink them) | 90 days after suspension, owner warned 7 days before | `dataErasure` + `saasMode` |
| Audit trail | `AuditLog` TTL index | Audit entries | Auto-expire (180 days); **never** hard-deleted by erasure | Live |

The live delete paths remove access and public reach at once (shared teardown,
`src/services/orgTeardown.js`), but they do **not** deep-erase every row a
workspace's content left behind (for example `ReportSnapshot` history of an
account deleted without the erase route). Deep erasure on account deletion is
still an open retention decision. For a GDPR erasure request use the erase
routes. Erasure does **not** archive: export first (`dataExport`).

A partial erasure is never certified: the parent workspace or org row is kept,
the response is `500 partial`, and a retry finishes the job. A Stripe cancel
that fails keeps its subscription row as the retry handle.

## Data categories

### Per-workspace (deleted by `deleteWorkspaceData`)

| Category | Collection(s) | Scope field | Purpose |
|----------|---------------|-------------|---------|
| Content / articles | `Content`, `Plan`, `AgentUsageLog` | `workspaceId` (+ `contentId`) | The customer's authored content and generation history |
| AI visibility tracking | `AiTracker`, `AiTrackerPrompt`, `AiTrackerScan`, `AiTrackerCompetitor` | `workspaceId` / `trackerId` | Brand-visibility monitoring the customer configured |
| Keyword research | `KeywordResearchHistory` | `workspaceId` | Saved keyword lookups |
| Reports | `ReportSnapshot`, `ReportShare`, `ReportDesign` | `workspaceId` | Generated performance reports, public share links, Report Builder layouts |
| Monthly report email | `ReportSchedule`, `ReportDelivery`, `ReportEmailSuppression` | `workspaceId` | Contact emails, per-month send ledger (recipient emails), unsubscribes |
| AI conversations | `AiThread`, `AiThreadMessage` | `workspaceId` / `threadId` | The user's prompts and replies per document |
| Site / crawl data | `Site`, `GscPeriodStat`, `Opportunity`, `ContentOutcome`, `Sitemap`, `CrawlPage`, `SitemapRunSnapshot` | `workspaceId` / `sitemapId` | Search Console data, derived opportunities and outcomes, crawl + sitemap data |
| Analytics links | `Ga4SiteLink`, `BingSiteLink`, `IndexNowConfig`, `IndexNowSubmission` | site of the workspace | GA4 / Bing Webmaster links and IndexNow submissions |
| AI Visits | `AiVisitSite`, `AiVisitDay`, `AiVisitPage` | `workspaceId` (+ `siteId` = the tracked site) | Tracked websites (host, sealed server key, last 50 events: bot or assistant id, path, status), daily counts of AI bot hits and AI referred visits, and per page daily counts. Crawler and visitor IP addresses are used once to verify the bot and are **never stored**; user agents are reduced to a bot id. Deleted with the workspace or org through `integrationsPurge` (a workspace move keeps them). TTL: day rows 400 days, page rows 120 days. Exported without any key field |
| Generation telemetry | `GenerationSnapshot` | `workspaceId` | Inputs and outputs of AI runs (no TTL) |
| Cost ledger | `AiCostLedger` | `workspaceId` | Our AI cost accounting. Scrubbed (tenant ids removed), not deleted |
| Stored files | B2 `images/<workspaceId>/`, `brand-voice/<workspaceId>/` | prefix | Uploaded article images, brand voice documents and avatar pictures. Deleted by the erase routes only |
| Brand assets | `BrandVoice`, `Avatar` | `workspace` | Brand voice profiles and avatars |
| Membership & usage | `WorkspaceMember`, `WorkspaceUsageTracker` | `workspaceId` | Who can access the workspace + per-period quota counters |
| Pending invites | `Invite` | `workspaceIds` (array) | Unaccepted invitations targeting the workspace (holds invitee email) |
| Client billing | `ClientSubscription` | `workspaceId` | The client's subscription (also canceled on Stripe before deletion) |

### Per-org (additionally deleted by `deleteOrgData`)

| Category | Collection(s) | Scope field | Purpose |
|----------|---------------|-------------|---------|
| Agency plans / pricing | `AgencyPlan` | `organizationId` | The reseller's client-facing plan catalog |
| Branding | `BrandConfig` | `organizationId` | White-label brand config and the sender domain record (the Brevo sender domain is removed first) |
| Report templates | `OrgReportTemplate` | `organizationId` | Agency report layouts |
| Credits & billing | `Credit`, `CreditTransaction`, `Subscription` | `organizationId` | Credit balance/ledger + the agency's platform subscription (canceled on Stripe before deletion) |
| Custom domains | `Domain` | `organizationId` | Tenant domains (Cloudflare hostnames removed before deletion) |
| Integrations | `GscConnection`, `Ga4Connection`, `BingConnection` | `organizationId` | Google Search Console, GA4 and Bing connections (the Google grant is revoked first) |
| Members & invites | `OrgMember`, `Invite` | `organizationId` | Org membership + pending invites |
| Email templates | `TriggerableEmailTemplate` | `organizationId` | Custom lifecycle email templates |
| Usage counters | `UsageTracker` | `organizationId` | Org-level quota counters |

### Deliberately NOT deleted

| Data | Where | Why retained |
|------|-------|--------------|
| Audit log | `AuditLog` | Compliance/accountability trail (proof of the deletion itself). TTL-expires on its own schedule. |
| Usage rollups | `ObservationDailyRollup`, `UserActivityRollup` | Aggregated product metrics keyed by org/user. Not yet scrubbed on erasure (open item). |
| AI bot IP ranges | `AiVisitIpRange` | Public IP range files that AI operators publish (global, no tenant data). Refreshed daily. |
| User account | `User` | The org owner may own or belong to other organizations; erasing an org must not delete the person. Delete a `User` only on a dedicated account-deletion request. |
| Stripe / Cloudflare records | External | Erasure cancels Stripe subs and removes Cloudflare hostnames best-effort, but Stripe retains its own records per its retention policy. |

## Operational notes

- **Coverage is manual.** `deletionService` enumerates collections explicitly. A
  new tenant-scoped model that is not added leaves orphaned data (an incomplete
  erasure). The service header and this file both flag that requirement.
- **Idempotent.** Every deletion re-runs cleanly; the purge marks `purgedAt` and
  clears `purgeAt` so a suspended org is purged once.
- **External teardown is checked.** A Stripe cancel or Cloudflare delete that
  fails is reported, its row is kept as the retry handle, and the erasure is
  not certified until a retry succeeds. On the purge path these are already
  torn down by `suspend()`.
- **Moved workspaces.** A workspace moved to another org keeps rows stamped
  with the old org id. Org-level deletes skip them (they belong to the new org).

## Sub-processors

| Sub-processor | What it processes | Why |
|---------------|-------------------|-----|
| The MongoDB host (check MONGODB_URI) | All application data | Primary database |
| Railway | Application hosting, logs | Runs the backend and frontend |
| Backblaze B2 | Uploaded images, brand voice documents | File storage |
| Stripe (and Stripe Connect accounts of agencies) | Billing contacts, subscriptions, payments | Billing |
| Brevo (SMTP relay and sender-domain API) | Recipient addresses, email bodies | Transactional email, white-label sender domains |
| Cloudflare (Cloudflare for SaaS) | Tenant hostnames, request metadata | Custom domains, TLS |
| Google (OAuth, Search Console, GA4) | Google account email, site metrics | Sign-in and integrations the customer connects |
| Microsoft Bing Webmaster | Site metrics | Integration the customer connects |
| OpenRouter and the model providers behind it | Prompts and content sent for generation | AI writing, audits, AI search tracking |
| DataForSEO, Serper | Keywords and queries | SERP and keyword data |

Keep this list in sync with the providers configured in the backend env.
