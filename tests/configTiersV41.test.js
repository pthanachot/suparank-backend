/**
 * Phase 5 — configTiers.js must equal v4.1 Table 1 (LIVE cells).
 *
 * SPEC-ORACLE: EXPECTED is transcribed DIRECTLY from GEO-PRICING-v4.md Table 1.
 * If a cell here disagrees with configTiers.js, the default assumption is that
 * configTiers is wrong — fix the config, not this fixture. Only edit a cell when
 * Table 1 itself changes.
 *
 * Credits (creditsPerMonth) are pinned as of the launch pricing: 0 / 2000 / 6000 / 15000.
 * Free's pool is 0 (recurring) — its in-editor AI is the one-time 50 sample
 * seeded at bootstrap (creditRules.FREE_SAMPLE_POOL_CREDITS), not this field.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { TIERS } = require('../src/scripts/configTiers');
const TierConfig = require('../src/models/TierConfig');

// Launch pricing (2026-12-18, px/SPEC.md P1; GEO-PRICING-v5.md Table 1) — LIVE cells. null = unlimited.
const EXPECTED = {
  free: {
    monthlyPrice: 0,
    maxArticlesPerMonth: 2, articleLimitType: 'lifetime',
    maxAiTrackerPromptsPerMonth: 5, aiTrackerPromptLimitType: 'lifetime',
    // Free tracker-instance cap is a STOPGAP 1 (NOT Table 1's "Monitors (alert rules)=0"):
    // 0 would 429-block Free's only path to its 5 one-off checks. See configTiers.js.
    maxAiTrackerMonitors: 1, maxAiTrackerPlatforms: 2, aiTrackerRefreshInterval: 'weekly',
    maxAiTrackerDailyPrompts: null, aiTrackerExtraClientDailyPrompts: 0, maxAiTrackerPromptsPerMonitor: 5,
    maxKeywordLookupsPerMonth: 20, keywordLimitType: 'lifetime',
    maxAuditsPerMonth: 5, auditLimitType: 'lifetime',
    maxBrandVoices: 1, maxAvatars: 1, maxWorkspaces: 1, maxExtraClients: 0, extraClientPrice: 0,
    maxSites: 1, maxCrawlPages: 100,
    maxSeats: 1, extraSeatPrice: 0, clientViewers: 0,
    contentVersionHistoryDays: 7, supportTier: 'docs',
    creditsPerMonth: 0, creditLimitType: 'lifetime',
  },
  standard: {
    monthlyPrice: 29, yearlyPrice: 290,
    maxArticlesPerMonth: 10, articleLimitType: 'monthly',
    maxAiTrackerPromptsPerMonth: 50, aiTrackerPromptLimitType: 'monthly',
    maxAiTrackerMonitors: 3, maxAiTrackerPlatforms: 6, aiTrackerRefreshInterval: 'weekly',
    maxAiTrackerDailyPrompts: 5, aiTrackerExtraClientDailyPrompts: 0, maxAiTrackerPromptsPerMonitor: 100,
    maxKeywordLookupsPerMonth: 1000, keywordLimitType: 'monthly',
    maxAuditsPerMonth: 50, auditLimitType: 'monthly',
    maxBrandVoices: 1, maxAvatars: 2, maxWorkspaces: 1, maxExtraClients: 0, extraClientPrice: 0,
    maxSites: 3, maxCrawlPages: 1000,
    maxSeats: 2, extraSeatPrice: 0, clientViewers: 3,
    contentVersionHistoryDays: 30, supportTier: 'email24h',
    creditsPerMonth: 2000, creditLimitType: 'monthly',
  },
  professional: {
    monthlyPrice: 129, yearlyPrice: 1290,
    maxArticlesPerMonth: 40, articleLimitType: 'monthly',
    maxAiTrackerPromptsPerMonth: 500, aiTrackerPromptLimitType: 'monthly',
    maxAiTrackerMonitors: 10, maxAiTrackerPlatforms: 6, aiTrackerRefreshInterval: 'daily',
    maxAiTrackerDailyPrompts: 50, aiTrackerExtraClientDailyPrompts: 0, maxAiTrackerPromptsPerMonitor: 100,
    maxKeywordLookupsPerMonth: 5000, keywordLimitType: 'monthly',
    maxAuditsPerMonth: 200, auditLimitType: 'monthly',
    maxBrandVoices: 5, maxAvatars: 5, maxWorkspaces: 5, maxExtraClients: 0, extraClientPrice: 0,
    maxSites: 10, maxCrawlPages: 5000,
    maxSeats: 5, extraSeatPrice: 10, clientViewers: 10,
    contentVersionHistoryDays: 90, supportTier: 'priority12h',
    creditsPerMonth: 6000, creditLimitType: 'monthly',
  },
  agency: {
    monthlyPrice: 299, yearlyPrice: null,
    maxArticlesPerMonth: 150, articleLimitType: 'monthly',
    maxAiTrackerPromptsPerMonth: 1500, aiTrackerPromptLimitType: 'monthly',
    maxAiTrackerMonitors: null, maxAiTrackerPlatforms: 6, aiTrackerRefreshInterval: 'daily',
    maxAiTrackerDailyPrompts: 150, aiTrackerExtraClientDailyPrompts: 10, maxAiTrackerPromptsPerMonitor: 100,
    maxKeywordLookupsPerMonth: 25000, keywordLimitType: 'monthly',
    maxAuditsPerMonth: 1000, auditLimitType: 'monthly',
    maxBrandVoices: null, maxAvatars: null, maxWorkspaces: 15, maxExtraClients: 25, extraClientPrice: 19,
    maxSites: null, maxCrawlPages: 25000,
    maxSeats: 15, extraSeatPrice: 10, clientViewers: null,
    contentVersionHistoryDays: 365, supportTier: 'slack',
    creditsPerMonth: 15000, creditLimitType: 'monthly',
  },
};

test('configTiers matches v4.1 Table 1 for every LIVE cell', () => {
  assert.deepEqual(TIERS.map((t) => t.tier).sort(), Object.keys(EXPECTED).sort());
  for (const [tier, want] of Object.entries(EXPECTED)) {
    const cfg = TIERS.find((t) => t.tier === tier);
    assert.ok(cfg, `tier ${tier} present`);
    for (const [field, value] of Object.entries(want)) {
      assert.strictEqual(cfg[field], value, `${tier}.${field}: expected ${value}, got ${cfg[field]}`);
    }
  }
});

test('Free is a fixed lifetime bundle (article/keyword/audit/tracker one-time)', () => {
  const free = TIERS.find((t) => t.tier === 'free');
  assert.equal(free.articleLimitType, 'lifetime');
  assert.equal(free.keywordLimitType, 'lifetime');
  assert.equal(free.auditLimitType, 'lifetime');
  assert.equal(free.aiTrackerPromptLimitType, 'lifetime');
});

test('every tier can create >=1 AI Tracker instance (else the tracker feature is dead)', () => {
  // maxAiTrackerMonitors is the tracker-INSTANCE cap; setup/createMonitor block at
  // `count >= limit`, so any tier at 0 (or a positive tier that only offers one-off
  // checks) cannot run the tracker at all. null = unlimited. Guards the Free stopgap.
  for (const t of TIERS) {
    assert.ok(
      t.maxAiTrackerMonitors == null || t.maxAiTrackerMonitors >= 1,
      `${t.tier}.maxAiTrackerMonitors must be >=1 (or null); got ${t.maxAiTrackerMonitors} — 0 locks the tracker`
    );
  }
});

test('extra editor seat is $10 on both paid tiers that offer it (Pro, Agency)', () => {
  assert.equal(TIERS.find((t) => t.tier === 'professional').extraSeatPrice, 10);
  assert.equal(TIERS.find((t) => t.tier === 'agency').extraSeatPrice, 10);
  assert.equal(TIERS.find((t) => t.tier === 'free').extraSeatPrice, 0);
});

test('new fields (clientViewers, supportTier) survive the TierConfig schema', () => {
  // Mongoose strict mode would drop undeclared fields → this proves the schema
  // declares them, so syncTiers actually persists the values.
  const doc = new TierConfig(TIERS.find((t) => t.tier === 'professional'));
  assert.equal(doc.clientViewers, 10);
  assert.equal(doc.supportTier, 'priority12h');
  assert.equal(doc.extraSeatPrice, 10);
});

test('AI Visits limits (aiv/SPEC.md D3) are set per tier and survive the TierConfig schema', () => {
  // Not a Table 1 cell: the owner set these for the AI Visits launch. Strict
  // mode would drop undeclared fields, so syncTiers would persist nothing.
  const want = {
    free: { maxAiVisitSites: 1, aiVisitsDailyEventCap: 2000 },
    standard: { maxAiVisitSites: 3, aiVisitsDailyEventCap: 20000 },
    professional: { maxAiVisitSites: 10, aiVisitsDailyEventCap: 100000 },
    agency: { maxAiVisitSites: null, aiVisitsDailyEventCap: 250000 },
  };
  for (const [tier, fields] of Object.entries(want)) {
    const cfg = TIERS.find((t) => t.tier === tier);
    const doc = new TierConfig(cfg);
    for (const [field, value] of Object.entries(fields)) {
      assert.strictEqual(cfg[field], value, `${tier}.${field} in configTiers`);
      assert.strictEqual(doc[field], value, `${tier}.${field} survives the schema`);
    }
  }
});

test('AI Audits limits (aud/SPEC.md D1; GEO-PRICING-v5.md Table 1) are set per tier and survive the TierConfig schema', () => {
  const want = {
    free: { maxVisibilityAuditsPerMonth: 1, visibilityAuditLimitType: 'lifetime' },
    standard: { maxVisibilityAuditsPerMonth: 5, visibilityAuditLimitType: 'monthly' },
    professional: { maxVisibilityAuditsPerMonth: 25, visibilityAuditLimitType: 'monthly' },
    agency: { maxVisibilityAuditsPerMonth: 100, visibilityAuditLimitType: 'monthly' },
  };
  for (const [tier, fields] of Object.entries(want)) {
    const cfg = TIERS.find((t) => t.tier === tier);
    const doc = new TierConfig(cfg);
    for (const [field, value] of Object.entries(fields)) {
      assert.strictEqual(cfg[field], value, `${tier}.${field} in configTiers`);
      assert.strictEqual(doc[field], value, `${tier}.${field} survives the schema`);
    }
  }
  // A row nobody filled in gives no audits, never unlimited ones.
  assert.strictEqual(new TierConfig({ tier: 'free', displayName: 'Free' }).maxVisibilityAuditsPerMonth, 0);
});

test('supportTier enum rejects an unknown value', () => {
  const doc = new TierConfig({ tier: 'free', displayName: 'Free', supportTier: 'carrier-pigeon' });
  const err = doc.validateSync();
  assert.ok(err && err.errors.supportTier, 'invalid supportTier should fail schema validation');
});
