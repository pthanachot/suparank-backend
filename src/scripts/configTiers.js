const TierConfig = require('../models/TierConfig');

/**
 * Tier configuration — the source of truth for per-tier limits.
 *
 * THIS FILE IS THE SOURCE OF TRUTH. Changes here are synced to the
 * database on every server startup. Do not edit values in MongoDB directly.
 *
 * null = unlimited for numeric limits.
 * limitType 'lifetime' = one-time allotment (free tier).
 * limitType 'monthly'  = resets each billing cycle.
 */

const TIERS = [
  {
    tier: 'free',
    displayName: 'Free',
    monthlyPrice: 0,
    yearlyPrice: 0,
    // Launch pricing (2026-12-18, px/SPEC.md P1) — Free: fixed lifetime bundles
    // (2 articles, 5 audits, 20 keyword searches, 5 one-off tracker checks on 2
    // engines), budget model preset, 0 recurring monitors, 50-credit sample.
    maxArticlesPerMonth: 2,
    articleLimitType: 'lifetime',
    maxAiTrackerPromptsPerMonth: 5,
    aiTrackerPromptLimitType: 'lifetime',
    // Phase 11 (kept at 1, deliberately): Table 1's "Monitors (alert rules)=0"
    // for Free means NO automated/recurring monitoring. maxAiTrackerMonitors here
    // is the tracker-INSTANCE cap (a DIFFERENT axis): setup/createMonitor block at
    // `count >= limit`, so 0 would lock Free out of the AI Tracker entirely — its
    // "5 one-off checks" can only live inside one tracker instance. So Free keeps 1
    // instance to hold those manual checks. The "0 recurring monitoring" half is
    // enforced separately in executeScan (step 2a): scheduled cron scans are
    // ZERO-CREDIT, so the credit model does NOT gate them — instead the scan
    // chokepoint UNSCHEDULES (nextScanAt=null) and skips any scheduled scan for a
    // Free-tier org. Manual on-demand refreshes (force=true) still run. Net: Free
    // gets 1 instance for 5 manual checks and 0 recurring scans — exactly Table 1.
    maxAiTrackerMonitors: 1,
    maxAiTrackerPlatforms: 2,
    // Free has no scheduled scans, so no active-prompt pool (null = not applicable).
    maxAiTrackerDailyPrompts: null,
    aiTrackerExtraClientDailyPrompts: 0,
    maxAiTrackerPromptsPerMonitor: 5,
    aiTrackerRefreshInterval: 'weekly',
    maxKeywordLookupsPerMonth: 20,
    keywordLimitType: 'lifetime',
    maxAuditsPerMonth: 5,
    auditLimitType: 'lifetime',
    maxBrandVoices: 1,
    maxAvatars: 1,
    maxWorkspaces: 1,
    maxExtraClients: 0,
    extraClientPrice: 0,

    maxSites: 1,
    sitesSyncFrequency: 'weekly',
    maxSitemaps: 2,
    maxCrawlPages: 100,
    // AI Visits (aiv/SPEC.md D3): tracked sites per org, events per site per UTC day.
    maxAiVisitSites: 1,
    aiVisitsDailyEventCap: 2000,
    // AI Audits (aud/SPEC.md D1): prospect audits per org. Free: one in total.
    maxVisibilityAuditsPerMonth: 1,
    visibilityAuditLimitType: 'lifetime',
    maxSeats: 1,
    extraSeatPrice: 0,
    clientViewers: 0,
    supportTier: 'docs',
    // Phase 7: Free has NO monthly/recurring credit pool. Its in-editor AI is
    // funded by a ONE-TIME 200-credit lifetime sample seeded at org bootstrap
    // (creditRules.FREE_SAMPLE_POOL_CREDITS → user_free pool), separate from this
    // field. creditsPerMonth stays 0 so nothing recurring is ever granted.
    creditsPerMonth: 0,
    creditLimitType: 'lifetime',
    contentVersionHistoryDays: 7,
    custom: {
      creditDeductionFlags: {
        aiChat: true,
        aiAgent: true,
        brandVoiceTest: true,
        avatarTest: true,
        contentAudit: true,
        writingQualityAudit: true,
        aiTrackerScan: true,
      },
    },
  },
  {
    tier: 'standard',
    displayName: 'Standard',
    monthlyPrice: 29,
    yearlyPrice: 290, // 2 months free
    // Launch pricing (px/SPEC.md P1) — Standard $29: 1 workspace, 10 articles/mo,
    // 25 active prompts weekly (= 5 daily-equivalent; weekly-only plan), 6 engines,
    // 2 seats + 3 client viewers, 2,000 credits.
    maxArticlesPerMonth: 10,
    articleLimitType: 'monthly',
    // Churn guard only (new prompts per month). The real cap is the ACTIVE
    // pool below (maxAiTrackerDailyPrompts, daily-equivalent; 1 daily = 5 weekly).
    maxAiTrackerPromptsPerMonth: 50,
    aiTrackerPromptLimitType: 'monthly',
    maxAiTrackerMonitors: 3,
    maxAiTrackerPlatforms: 6,
    maxAiTrackerDailyPrompts: 5,
    aiTrackerExtraClientDailyPrompts: 0,
    maxAiTrackerPromptsPerMonitor: 100,
    aiTrackerRefreshInterval: 'weekly',
    maxKeywordLookupsPerMonth: 1000,
    keywordLimitType: 'monthly',
    maxAuditsPerMonth: 50,
    auditLimitType: 'monthly',
    maxBrandVoices: 1,
    maxAvatars: 2,
    maxWorkspaces: 1,
    maxExtraClients: 0,
    extraClientPrice: 0,
    maxSites: 3,
    sitesSyncFrequency: 'weekly',
    maxSitemaps: 5,
    maxCrawlPages: 1000,
    maxAiVisitSites: 3,
    aiVisitsDailyEventCap: 20000,
    maxVisibilityAuditsPerMonth: 5,
    visibilityAuditLimitType: 'monthly',
    maxSeats: 2,
    extraSeatPrice: 0,
    clientViewers: 3,
    supportTier: 'email24h',
    creditsPerMonth: 2000,
    creditLimitType: 'monthly',
    contentVersionHistoryDays: 30,
    custom: {
      creditDeductionFlags: {
        aiChat: true,
        aiAgent: true,
        brandVoiceTest: true,
        avatarTest: true,
        contentAudit: true,
        writingQualityAudit: true,
        aiTrackerScan: true,
      },
    },
  },
  {
    tier: 'professional',
    displayName: 'Pro', // the name every page sells (tier id stays 'professional')
    monthlyPrice: 129,
    yearlyPrice: 1290, // 2 months free
    // Launch pricing (px/SPEC.md P1) — Pro $129: 5 client workspaces, 40 articles/mo,
    // 50 daily prompts (or 250 weekly), 6 engines, branded PDF client reports,
    // 5 seats (+$10) + 10 client viewers, 6,000 credits.
    maxArticlesPerMonth: 40,
    articleLimitType: 'monthly',
    maxAiTrackerPromptsPerMonth: 500, // churn guard (new prompts per month)
    aiTrackerPromptLimitType: 'monthly',
    maxAiTrackerMonitors: 10,
    maxAiTrackerPlatforms: 6,
    maxAiTrackerDailyPrompts: 50,
    aiTrackerExtraClientDailyPrompts: 0,
    maxAiTrackerPromptsPerMonitor: 100,
    aiTrackerRefreshInterval: 'daily',
    maxKeywordLookupsPerMonth: 5000,
    keywordLimitType: 'monthly',
    maxAuditsPerMonth: 200,
    auditLimitType: 'monthly',
    maxBrandVoices: 5,
    maxAvatars: 5,
    maxWorkspaces: 5,
    maxExtraClients: 0,
    extraClientPrice: 0,
    maxSites: 10,
    sitesSyncFrequency: 'daily',
    maxSitemaps: 15,
    maxCrawlPages: 5000,
    maxAiVisitSites: 10,
    aiVisitsDailyEventCap: 100000,
    maxVisibilityAuditsPerMonth: 25,
    visibilityAuditLimitType: 'monthly',
    maxSeats: 5,
    extraSeatPrice: 10,
    clientViewers: 10,
    supportTier: 'priority12h',
    creditsPerMonth: 6000, // launch pricing (px/SPEC.md P1)
    creditLimitType: 'monthly',
    contentVersionHistoryDays: 90,
    custom: {
      // Own logo and colours on client report PDFs ("Prepared by"), px/SPEC.md P7.
      // Full white-label (domain, email, portal) stays Agency-only (whiteLabel).
      brandedReports: true,
      // 14-day card trial allowed on this plan (px/SPEC.md P11).
      trialEligible: true,
      creditDeductionFlags: {
        aiChat: true,
        aiAgent: true,
        brandVoiceTest: true,
        avatarTest: true,
        contentAudit: true,
        writingQualityAudit: true,
        aiTrackerScan: true,
      },
    },
  },
  {
    tier: 'agency',
    displayName: 'Agency',
    monthlyPrice: 299,
    // Annual is closed for Agency at launch (px/SPEC.md P1): null = not sold.
    yearlyPrice: null,
    // Launch pricing (px/SPEC.md P1) — Agency $299: 15 client workspaces, then $19
    // per extra client (each +1 workspace and +10 daily prompts) up to 40; 150
    // articles/mo; 150 daily prompts (or 750 weekly); 6 engines; white-label
    // reports and monthly client emails; 15 seats (+$10) + unlimited client
    // viewers; 15,000 credits; onboarding call.
    maxArticlesPerMonth: 150,
    articleLimitType: 'monthly',
    maxAiTrackerPromptsPerMonth: 1500, // churn guard (new prompts per month)
    aiTrackerPromptLimitType: 'monthly',
    maxAiTrackerMonitors: null,  // unlimited
    maxAiTrackerPlatforms: 6,
    maxAiTrackerDailyPrompts: 150,
    aiTrackerExtraClientDailyPrompts: 10,
    maxAiTrackerPromptsPerMonitor: 100,
    aiTrackerRefreshInterval: 'daily',
    maxKeywordLookupsPerMonth: 25000,
    keywordLimitType: 'monthly',
    maxAuditsPerMonth: 1000,
    auditLimitType: 'monthly',
    maxBrandVoices: null,   // unlimited
    maxAvatars: null,       // unlimited
    maxWorkspaces: 15,
    // Extra client workspaces bought at $19/mo each (Stripe add-on item). The
    // effective cap is maxWorkspaces + purchased (tierService overlay), max 40.
    maxExtraClients: 25,
    extraClientPrice: 19,
    maxSites: null,          // unlimited
    sitesSyncFrequency: 'daily',
    maxSitemaps: 50,
    maxCrawlPages: 25000,
    maxAiVisitSites: null,   // unlimited
    aiVisitsDailyEventCap: 250000,
    maxVisibilityAuditsPerMonth: 100,
    visibilityAuditLimitType: 'monthly',
    maxSeats: 15,
    extraSeatPrice: 10,
    clientViewers: null,     // unlimited
    supportTier: 'slack',
    creditsPerMonth: 15000, // launch pricing (px/SPEC.md P1)
    creditLimitType: 'monthly',
    contentVersionHistoryDays: 365, // v4.1: 12 months
    custom: {
      // Pro + Agency: own logo and colours on client report PDFs (px/SPEC.md P7).
      brandedReports: true,
      // Agency only: scheduled monthly client report emails (px/SPEC.md P8).
      monthlyClientEmails: true,
      // 14-day card trial allowed on this plan (px/SPEC.md P11).
      trialEligible: true,
      // White-label entitlement — gates BrandConfig (custom branding),
      // and later tenant domains + per-tenant email (Phases 8-12).
      whiteLabel: true,
      // SaaS mode entitlement — gates agencies rebilling their own clients
      // via Stripe Connect (Phase 16). Folds into the existing agency tier.
      saasMode: true,
      creditDeductionFlags: {
        aiChat: true,
        aiAgent: true,
        brandVoiceTest: true,
        avatarTest: true,
        contentAudit: true,
        writingQualityAudit: true,
        aiTrackerScan: true,
      },
    },
  },
];

async function syncTiers() {
  let upserted = 0;
  let updated = 0;

  const configTiers = TIERS.map((t) => t.tier);

  for (const config of TIERS) {
    const result = await TierConfig.updateOne(
      { tier: config.tier },
      { $set: config },
      { upsert: true }
    );
    if (result.upsertedCount > 0) upserted++;
    else if (result.modifiedCount > 0) updated++;
  }

  // Remove tiers no longer in config
  const removed = await TierConfig.deleteMany({ tier: { $nin: configTiers } });

  // Flush the in-memory tier cache so stale data isn't served
  try {
    const { clearTierCache } = require('../services/tierService');
    clearTierCache();
  } catch { /* tierService may not be loaded yet during standalone sync */ }

  console.log(`[syncTiers] ${upserted} created, ${updated} updated, ${removed.deletedCount} removed`);
}

module.exports = { syncTiers, TIERS };
