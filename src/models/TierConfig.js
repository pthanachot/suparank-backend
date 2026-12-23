const mongoose = require('mongoose');

/**
 * TierConfig — stores pricing tier limits in MongoDB.
 *
 * One document per tier (free, standard, professional, agency).
 * Synced from src/scripts/configTiers.js on every server startup.
 * To change values, edit configTiers.js and restart the server.
 *
 * null = unlimited for numeric limits.
 * limitType = 'lifetime' means the allotment is one-time (free tier);
 *             'monthly' means it resets each billing cycle.
 */

const tierConfigSchema = new mongoose.Schema(
  {
    tier: {
      type: String,
      required: true,
      unique: true,
      enum: ['free', 'standard', 'professional', 'agency'],
    },
    displayName: { type: String, required: true },
    monthlyPrice: { type: Number, default: 0 },
    // null = no annual price sold for this tier (Agency at launch, px/SPEC.md P1).
    yearlyPrice: { type: Number, default: 0 },

    // ── Articles ──
    maxArticlesPerMonth: { type: Number, default: null },
    articleLimitType: {
      type: String,
      enum: ['monthly', 'lifetime'],
      default: 'monthly',
    },

    // ── AI Tracker ──
    maxAiTrackerPromptsPerMonth: { type: Number, default: null },
    aiTrackerPromptLimitType: {
      type: String,
      enum: ['monthly', 'lifetime'],
      default: 'monthly',
    },
    maxAiTrackerMonitors: { type: Number, default: 1 },
    maxAiTrackerPlatforms: { type: Number, default: 2 },
    // Hard cap on active prompts per monitor. F4-15: previously, executeScan
    // did `.limit(500)` which silently truncated the back half of any
    // tracker that exceeded 500 active prompts. Enforced at addPrompt time.
    // null = unlimited.
    maxAiTrackerPromptsPerMonitor: { type: Number, default: 100 },
    // ACTIVE tracked-prompt pool per organization, in daily-equivalent prompts
    // (1 daily prompt = 5 weekly ones). null = not applicable (Free: no
    // scheduled scans). Enforced by services/trackerPromptCapacity.js. The
    // monthly counter above is only a churn guard (new prompts per month).
    maxAiTrackerDailyPrompts: { type: Number, default: null },
    // Daily-equivalent prompts each purchased extra client adds (Agency: 10).
    aiTrackerExtraClientDailyPrompts: { type: Number, default: 0 },
    aiTrackerRefreshInterval: {
      type: String,
      enum: ['daily', 'weekly'],
      default: 'weekly',
    },

    // ── Keywords ──
    maxKeywordLookupsPerMonth: { type: Number, default: null },
    keywordLimitType: {
      type: String,
      enum: ['monthly', 'lifetime'],
      default: 'monthly',
    },

    // ── Audits / Analyses ──
    maxAuditsPerMonth: { type: Number, default: null },
    auditLimitType: {
      type: String,
      enum: ['monthly', 'lifetime'],
      default: 'monthly',
    },

    // ── Brand Voice ──
    maxBrandVoices: { type: Number, default: null }, // null = unlimited

    // ── Avatars (writer personas) ──
    maxAvatars: { type: Number, default: null }, // null = unlimited

    // ── Workspaces ──
    maxWorkspaces: { type: Number, default: 1 },
    // Extra client workspaces purchasable as a Stripe add-on ($19/mo each on
    // Agency). Effective workspace cap = maxWorkspaces + purchased extras.
    maxExtraClients: { type: Number, default: 0 },
    extraClientPrice: { type: Number, default: 0 }, // USD per extra client per month

    // ── Sites / GSC ──
    maxSites: { type: Number, default: null }, // null = unlimited
    sitesSyncFrequency: {
      type: String,
      enum: ['daily', 'weekly'],
      default: 'weekly',
    },

    // ── Sitemap Crawler ──
    maxSitemaps: { type: Number, default: 3 },
    maxCrawlPages: { type: Number, default: 100 },

    // ── AI Visits (aiv/SPEC.md D3) ──
    // Tracked websites per ORGANIZATION (null = unlimited) and the events one
    // tracked site may record per UTC day (null = no cap). Top level on purpose:
    // `custom` is redacted for viewers and clients in tier-info.
    maxAiVisitSites: { type: Number, default: 1 },
    aiVisitsDailyEventCap: { type: Number, default: 2000 },

    // ── AI Audits (aud/SPEC.md D1) ──
    // Prospect audits one ORGANIZATION may run (NOT maxAuditsPerMonth, the
    // content audit). null = unlimited, but a MISSING value means none:
    // services/visibilityAudit/allowance.js reads undefined as 0, because each
    // audit is a paid scan. Hence default 0 here, not null.
    maxVisibilityAuditsPerMonth: { type: Number, default: 0 },
    visibilityAuditLimitType: {
      type: String,
      enum: ['monthly', 'lifetime'],
      default: 'monthly',
    },

    // ── Seats (organization members) ──
    maxSeats: { type: Number, default: 1 },
    extraSeatPrice: { type: Number, default: 0 }, // USD per extra seat per month ($10 on Pro/Agency)
    // Free (read-only, white-label) client viewer seats. null = unlimited (Agency).
    clientViewers: { type: Number, default: 0 },

    // ── Support (v4.1 Table 1) ──
    // docs → Free · email24h → Standard · priority12h (real priority queue) → Pro
    // · slack (+ onboarding) → Agency.
    supportTier: {
      type: String,
      enum: ['docs', 'email24h', 'priority12h', 'slack'],
      default: 'docs',
    },

    // ── Credits ──
    creditsPerMonth: { type: Number, default: null },
    creditLimitType: {
      type: String,
      enum: ['monthly', 'lifetime'],
      default: 'monthly',
    },

    // ── Content Version History ──
    contentVersionHistoryDays: { type: Number, default: 7 }, // how many days of revision history to keep

    // ── Multi-run AI-search sampling (Rec 12) ──
    // When true, analyses run each AI engine 3× and report citation appearance
    // RATES instead of one-shot citations. Roughly triples AI-search spend per
    // analysis (never the LLM pipeline), hence default false everywhere;
    // enable per-tier deliberately.
    multiSample: { type: Boolean, default: false },

    // ── Future extensibility ──
    custom: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('TierConfig', tierConfigSchema);
