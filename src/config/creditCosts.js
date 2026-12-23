/**
 * Credit cost table — v4.1 Table 2 (Credit Deduction Schedule).
 *
 * SOURCE OF TRUTH for what each credit-metered action costs. Values are
 * transcribed directly from GEO-PRICING-v4.md "Table 2". One entry per action.
 *
 * Scope (Phase 6): `active: true` marks actions that EXIST end-to-end today (see
 * CAPABILITY-INVENTORY.md) and are therefore billable. Actions that are NEW-BUILD
 * / ROADMAP are `active: false` so the table is a complete reference, but nothing
 * bills them until the feature ships (resolveCredits throws on an inactive action).
 *
 * NOTE: `active` means "exists + priced", NOT "already routed". Routing each
 * active action through a gate/deduction is the Phase-6 worklist — some active
 * actions (image, keyword, brief/outline, rewrite, re-score, import, internal-
 * links, and the real voice/avatar paths) are still being wired. See the plan.
 *
 * Cost shapes:
 *   - `credits: N`                fixed cost.
 *   - `perRow` / `perActivePrompt` variable: multiply by a runtime count.
 *   - `variable(ctx)`            a function returning the credits for this call
 *                                 (e.g. AI chat: ≤8K tokens = 1, above = 2).
 *
 * `fixedBundleFree: true` marks the Free "core loop" bundle actions (article,
 * audit, keyword, tracker check). For a Free org these deduct 0 and are instead
 * count-gated by the tier's lifetime limits (Option B — see creditRules.js).
 *
 * `countOnly: true` (launch pricing, P15) marks an action that costs 0 credits
 * on EVERY tier and is metered by a count gate instead (articleGenerate).
 *
 * `markupClass` ties the action to one of the three cost-basis classes used for
 * top-up/pack pricing (see creditRules.MARKUP_CLASSES).
 *
 * DO NOT read these numbers directly for a deduction — call
 * creditRules.resolveCredits(action, ctx) so Option B + variable costs + the
 * zero-credit list are all applied consistently.
 */

/**
 * Most images one agent run may generate — the BILLING ceiling and, because
 * agentBilling derives IMAGE_BUDGET_PER_RUN from it, the engine's per-run
 * allowance. Keeping it one number is the invariant: were the allowance ever
 * raised above the billable cap, the images past the cap would be free.
 */
const IMAGE_MAX_BILLED_IMAGES = 4;

// ─── Content Editor ──────────────────────────────────────────
const CONTENT = {
  // Launch pricing (px/SPEC.md P15): an article is a COUNT only, on every
  // tier. countOnly makes resolveCredits return 0, so the article slot gate
  // (aiController.checkArticleAllowance / articleQuotaService) is the only
  // meter. `credits` stays 0 so any direct reader of the table agrees.
  articleGenerate: {
    credits: 0, countOnly: true, active: true, fixedBundleFree: true, markupClass: 'platform_ai',
    note: 'Full article (research→draft→optimize→score). Count only: 0 credits on every tier; '
      + 'each article takes one slot of the plan allowance (Free: 2 lifetime).',
  },
  fullDocRewrite: {
    credits: 50, active: false, markupClass: 'platform_ai',
    note: 'DEFERRED — the distinct "full-document regenerate" /rewrite action is not '
      + 'wired: no route resolves it. Operationally, full-doc rewrites bill fullDocPass (25) '
      + 'or take an article slot (articleGenerate, count only) via the agent path. Per Table 2 ("wired only for existing '
      + 'actions; deferred actions not billed until shipped") this stays inactive until the '
      + 'writing-engine /rewrite ships as its own metered action. (Phase-14 review.)',
  },
  aiChatMessage: {
    credits: 1, active: true, markupClass: 'platform_ai',
    variable: (ctx) => ((ctx?.tokens ?? 0) > 8000 ? 2 : 1),
    note: 'AI chat message per reply: ≤8K tokens = 1, above = 2.',
  },
  inlineAction: {
    credits: 2, active: true, markupClass: 'platform_ai',
    note: 'Inline rewrite / expand / shorten / tone.',
  },
  fullDocPass: {
    credits: 25, active: true, markupClass: 'platform_ai',
    note: 'Full-doc pass: voice rewrite / humanize. (translate NOT built — see inventory #5.) Cap 40K.',
  },
  // Phase 3 (image economics): a PER-IMAGE price, not a per-call one. Two
  // callers, deliberately priced by the same unit:
  //   - POST …/ai/generate-image makes exactly one image and passes no count,
  //     so units defaults to 1 and it still costs a flat 10 (unchanged).
  //   - the /image agent run passes ctx.images and is priced through
  //     creditRules.agentRunCredits, which adds the small inlineAction run
  //     base on top — a run that produced nothing still pays for its turns.
  // `cap` is the billing ceiling AND the source of the engine's per-run image
  // allowance (agentBilling.IMAGE_BUDGET_PER_RUN), one number on purpose: an
  // allowance larger than the billable maximum would hand out free images.
  // Only PAID provider calls are counted — the engine claims its budget for
  // raster generation and AI restyle, never for plain stock search (free) or
  // SVG (an LLM token call, already billed as tokens).
  imageGenerate: {
    credits: 10, active: true, markupClass: 'platform_ai',
    perImage: true, cap: IMAGE_MAX_BILLED_IMAGES,
    note: 'AI image generation (flash-image), 10 PER IMAGE. Agent runs add the inlineAction '
      + 'run base and cap at 4/run. Stock images (Pexels/Openverse) = 0 (zero-credit list).',
  },
  reScore: {
    credits: 10, active: true, markupClass: 'platform_ai',
    note: 'Re-score / re-optimize vs fresh SERP (delta run — Phase 3 fix #2).',
  },
  briefOutline: {
    credits: 20, active: true, markupClass: 'platform_ai',
    note: 'Content brief / outline (engine pipeline).',
  },
  importUrl: {
    credits: 5, active: true, markupClass: 'infra',
    note: 'Import from URL (Scrappey infra).',
  },
};

// ─── Keywords ────────────────────────────────────────────────
const KEYWORDS = {
  keywordLookup: {
    credits: 1, perRow: true, cap: 50, active: true, fixedBundleFree: true, markupClass: 'licensed_data',
    note: 'Keyword lookup, 1 credit/row delivered, capped at 50. Licensed data (DataForSEO/Serper). '
      + 'Free bundle = 0, count-gated (50 lifetime).',
  },
  promptResearch: {
    credits: 10, active: true, markupClass: 'platform_ai',
    note: 'AI prompt research (≤25 prompts). Lives in AI Tracker (inventory #13).',
  },
  // PARTIAL / not-a-distinct-metered-action today (inventory #11, #12) — do NOT bill.
  relatedIdeasReport: {
    credits: 1, perRow: true, cap: 50, active: false, markupClass: 'licensed_data',
    note: 'PARTIAL — delivered inline as relatedKeywords, no separate per-row endpoint. Not billed until built.',
  },
  serpDeepDive: {
    credits: 10, active: false, markupClass: 'licensed_data',
    note: 'PARTIAL — top-10 fetched but not analyzed as a keyword action. Not billed until built.',
  },
  // Search Clusters (kc/SPEC-v3.md "Pricing", v4 engines): one async run, a
  // flat base in every scenario (KR / tracker data reused or not), plus each
  // ticked live-check engine. Held at the gate price; settled at the base plus
  // every engine that returned at least one answer (clusteringSettleCredits)
  // when the run is done, refunded when it fails.
  clusteringRun: {
    credits: 15, moreCredits: 10, aiCheckCredits: 5, active: true, markupClass: 'platform_ai',
    // kc/SPEC-v4.md 2: a flat price per ticked live-check engine, covering its
    // worst case (one call per page, max 10 pages, no retry, no fallback chain).
    engineCredits: Object.freeze({ chatgpt: 5, gemini: 5, perplexity: 10, ai_mode: 10, ai_overview: 10, claude: 20 }),
    variable: (ctx = {}) => clusteringRunCredits(ctx),
    note: 'Search clusters run: 15 (new or drill down) or 10 (find more pages: no keyword gather), '
      + 'plus each ticked live-check engine (ChatGPT 5, Gemini 5, Perplexity 10, Google AI Mode 10, '
      + 'Google AI Overviews 10, Claude 20; one call per page, max 10). aiCheck:true alone = ChatGPT.',
  },
};

// ─── AI Tracker ──────────────────────────────────────────────
const TRACKER = {
  // Launch pricing (px/SPEC.md P15): a manual refresh is 15 credits per prompt
  // (single and refresh-all), up from 5. Scheduled scans stay 0.
  trackerRefreshAll: {
    credits: 15, perActivePrompt: true, active: true, markupClass: 'platform_ai',
    note: 'Refresh-all (Admin+): 15 × active prompts. In-allowance scheduled scans are 0 (zero-credit list).',
  },
  trackerRefreshSingle: {
    credits: 15, active: true, markupClass: 'platform_ai',
    note: 'On-demand refresh, single prompt all engines (Editor+). Phase 8: POST '
      + '.../prompts/:promptId/refresh. Flat 15 (one prompt); refresh-all is 15×n.',
  },
  extraPromptSlotDaily: {
    credits: 150, active: false, markupClass: 'platform_ai',
    note: 'ROADMAP — recurring credit-funded prompt slot (daily). 150/mo. Not built.',
  },
  extraPromptSlotWeekly: {
    credits: 25, active: false, markupClass: 'platform_ai',
    note: 'ROADMAP — recurring credit-funded prompt slot (weekly). 25/mo. Not built.',
  },
};

// ─── Audits ──────────────────────────────────────────────────
const AUDITS = {
  contentAudit: {
    credits: 5, active: true, fixedBundleFree: true, markupClass: 'platform_ai',
    note: 'GEO/content audit per page (K2.5 batched analyzer). Free bundle = 0, count-gated (5 lifetime).',
  },
  internalLinks: {
    credits: 10, active: true, markupClass: 'infra',
    note: 'Internal-link suggestion run. Deterministic phrase/stem matching — NOT an LLM (inventory #21); '
      + 'priced as compute/infra over the crawl site-graph, not model inference.',
  },
  scheduledReAudit: {
    credits: 5, active: false, markupClass: 'platform_ai',
    note: 'NEW-BUILD — scheduled delta re-audit, 5 per changed page. No re-audit scheduler yet.',
  },
  // AI Audits (aud/SPEC.md D1): a prospect's AI visibility audit. NOT the
  // content audit above. The plan's monthly count comes first; this price is
  // only paid for an audit over it, and only when an agency user asks for it
  // (services/visibilityAudit/allowance.js). Never spent by a visitor.
  visibilityAudit: {
    credits: 50, active: true, markupClass: 'platform_ai',
    note: 'AI Audits: one audit over the monthly allowance (up to 36 AI answers). '
      + 'Held at the start, settled when the report is ready, refunded when it fails.',
  },
};

// ─── Brand Voice ─────────────────────────────────────────────
const BRAND = {
  voiceExtraction: {
    credits: 25, active: false, markupClass: 'platform_ai',
    note: 'NOT WIRED (Phase 6 decision): no distinct voice-extraction endpoint exists. '
      + 'Brand-voice content is user-authored (saveBrandVoice — no AI), and voice APPLICATION '
      + 'during an article rewrite is already billed via the agent/chat path — a separate 25 '
      + 'here would double-charge. Kept inactive so a future accidental gate fails open (never '
      + 'charges) rather than billing a phantom action. Re-activate only if a standalone '
      + 'sample-based extraction pipeline is built.',
  },
  avatarCreate: {
    credits: 10, active: false, markupClass: 'platform_ai',
    note: 'INACTIVE (Brand Voice QA decision, Dec 2026): the avatar image is USER-UPLOADED, not '
      + 'AI-generated (inventory #23), and the automatic samples written on save (comparison + '
      + 'opening sample) are free previews: two short, rate-limited rewrites. The paid AI on the '
      + 'Brand Voice page is the explicit tests (brandVoiceTest, avatarTest), priced before they run. '
      + 'Kept inactive so a future accidental gate fails open (never charges); 10 is kept as the '
      + 'Table 2 history. Re-activate only if avatar creation gains a paid AI step of its own.',
  },
  // Test previews are ~150-word single /api/rewrite calls (compact role) — the
  // same size/shape as an inline edit, priced identically (2). Re-costed from a
  // hardcoded 3 in Phase 6 (route + controller previously bypassed the table).
  brandVoiceTest: {
    credits: 2, active: true, markupClass: 'platform_ai',
    note: 'Brand-voice test preview (~150 words, one /rewrite). Rate-limited separately.',
  },
  avatarTest: {
    credits: 2, active: true, markupClass: 'platform_ai',
    note: 'Avatar test preview (~150 words, one /rewrite). Rate-limited separately.',
  },
};

// ─── Search Clusters pricing helpers (kc/SPEC-v4.md 2) ──────
/** Live-check engine ids in CHECK_ENGINES order (evidence.js keeps the same list). */
const CLUSTER_CHECK_ENGINES = Object.freeze(['chatgpt', 'gemini', 'perplexity', 'ai_mode', 'ai_overview', 'claude']);

/**
 * The engines a clusteringRun ctx pays for: ctx.checkEngines (unique, known,
 * in CLUSTER_CHECK_ENGINES order) when it is an array; else ['chatgpt'] when
 * ctx.aiCheck === true (v3 compat); else [].
 */
function clusteringRunEngines(ctx = {}) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  if (Array.isArray(c.checkEngines)) {
    const want = new Set(c.checkEngines.filter((e) => typeof e === 'string'));
    return CLUSTER_CHECK_ENGINES.filter((id) => want.has(id));
  }
  return c.aiCheck === true ? ['chatgpt'] : [];
}

/** Base price: 10 for "find more pages", 15 for a new run or a drill down. */
function clusteringRunBase(ctx = {}) {
  return ctx && ctx.mode === 'more' ? KEYWORDS.clusteringRun.moreCredits : KEYWORDS.clusteringRun.credits;
}

function sumEngineCredits(engines) {
  const table = KEYWORDS.clusteringRun.engineCredits;
  return engines.reduce((n, id) => n + (table[id] || 0), 0);
}

/** The held (gate) price: base + every ticked engine. */
function clusteringRunCredits(ctx = {}) {
  return clusteringRunBase(ctx) + sumEngineCredits(clusteringRunEngines(ctx));
}

/**
 * The settled price of a done run: base + the engines that were ticked AND
 * returned at least one answer (answeredEngines from evidence.checkClusters).
 * Never above the held price.
 */
function clusteringSettleCredits({ mode, checkEngines, aiCheck, answeredEngines } = {}) {
  const ticked = clusteringRunEngines({ checkEngines, aiCheck });
  const answered = new Set(Array.isArray(answeredEngines) ? answeredEngines : []);
  return clusteringRunBase({ mode }) + sumEngineCredits(ticked.filter((id) => answered.has(id)));
}

const CREDIT_COSTS = {
  ...CONTENT,
  ...KEYWORDS,
  ...TRACKER,
  ...AUDITS,
  ...BRAND,
};

/** Actions that exist end-to-end and are wired to a live deduction. */
const ACTIVE_ACTIONS = Object.keys(CREDIT_COSTS).filter((k) => CREDIT_COSTS[k].active);

/** The Free "core loop" fixed-bundle actions (deduct 0 for Free, count-gated). */
const FIXED_BUNDLE_ACTIONS = Object.keys(CREDIT_COSTS).filter((k) => CREDIT_COSTS[k].fixedBundleFree);

// QA B42 follow-up: a chat is RESERVED at its upper tier (above 8K tokens)
// and settles at or below it. The route's pre-flight and the price the editor
// shows ("~N ⚡", whose tilde means "settles at or below") must both use this,
// or the menu quotes 1 while the server holds 2 and 402s a 1-credit balance.
const CHAT_RESERVE_TOKENS = 8001;

module.exports = {
  CREDIT_COSTS, ACTIVE_ACTIONS, FIXED_BUNDLE_ACTIONS, IMAGE_MAX_BILLED_IMAGES, CHAT_RESERVE_TOKENS,
  CLUSTER_CHECK_ENGINES, clusteringRunEngines, clusteringRunCredits, clusteringSettleCredits,
};
