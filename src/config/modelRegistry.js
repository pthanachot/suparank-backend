/**
 * Model Registry — the single source of truth for which models the app uses
 * and what they cost. Consumed by costLedgerService to price every LLM call
 * written to the AiCostLedger (Phase 1 of the v4.1 plan).
 *
 * Prices are USD per 1,000,000 tokens (input / output), sourced from public
 * provider/OpenRouter pricing as of 2026-01. THEY MUST BE VERIFIED AND KEPT
 * CURRENT — margin analysis (Phase 14) reads costs straight from this table.
 * When a provider changes a price, update it here and nowhere else.
 *
 * `flat` (USD per call) is used for image models that bill per image rather
 * than per token.
 *
 * Model ids are the exact strings passed to the provider. OpenRouter ids keep
 * their `provider/` prefix; direct-provider ids (used by the AI Tracker) are
 * the bare SKU. Both forms are registered explicitly so lookups are exact;
 * costFor() also falls back to prefix/suffix normalization for resilience.
 *
 * Cross-reference: AI-MODELS.md (full activity→model map),
 * writing-engine/models.json, engine/internal/pipeline/models.go.
 */

// in = input $/Mtok, out = output $/Mtok, flat = $/call (overrides token cost),
// retired = historical id the provider no longer serves (still priced, so old
// ledger rows keep their cost; skipped by scripts/checkModelCatalog.js)
//
// Models lane 2026-12-18 (SPEC M1-M7): OpenRouter returned zero endpoints for
// google/gemini-2.5-flash, google/gemini-2.5-pro, moonshotai/kimi-k2-0905 and
// xiaomi/mimo-v2.5; their successors are below, priced from the public
// catalogue (https://openrouter.ai/api/v1/models) on that day. Retired ids
// stay, marked historical, so old ledger rows and a stale env override still
// price. `node scripts/checkModelCatalog.js` reports dead or expiring ids.
const MODELS = {
  // ─── OpenRouter — writing-engine (Go) ────────────────────────────────
  // Paid writer/agent/slash default since 2026-12 (same price as 2.5-flash).
  'google/gemini-3.5-flash-lite':   { provider: 'openrouter', in: 0.30,  out: 2.50 },
  // Fallback for the flash-lite pools (Free tier, paid writer). Google
  // shutdown 2027-05-07.
  'google/gemini-3.1-flash-lite':   { provider: 'openrouter', in: 0.25,  out: 1.50 },
  // Premium preset agent (opt-in), successor of gemini-2.5-pro.
  'google/gemini-3.8-flash':        { provider: 'openrouter', in: 0.825, out: 4.125 },
  'google/gemini-2.5-flash-lite':   { provider: 'openrouter', in: 0.10,  out: 0.40 },
  'google/gemini-2.5-flash-image':  { provider: 'openrouter', in: 0.30,  out: 2.50, flat: 0.039 }, // Nano-Banana, ~$0.039/image; OpenRouter expiration 2027-03-15 (M8: unchanged until Feb 2027)
  'perplexity/sonar':               { provider: 'openrouter', in: 1.00,  out: 1.00 },
  // Retired by OpenRouter (zero endpoints since 2026-12); historical rows only.
  'google/gemini-2.5-flash':        { provider: 'openrouter', in: 0.30,  out: 2.50, retired: true },
  'google/gemini-2.5-pro':          { provider: 'openrouter', in: 1.25,  out: 10.00, retired: true },
  // Current Claude IDs used by the balanced/premium presets (writing-engine
  // models.json) and the engine's Claude fallbacks. Prices from the live
  // OpenRouter catalogue, 2026-11-18. Before these were added every premium
  // run was booked as an unknown model at $0.
  'anthropic/claude-sonnet-5.5':    { provider: 'openrouter', in: 2.00,  out: 10.00 },
  'anthropic/claude-opus-5.5':      { provider: 'openrouter', in: 4.00,  out: 20.00 },
  'anthropic/claude-haiku-5.5':     { provider: 'openrouter', in: 0.10,  out: 0.50 },
  // Retired by OpenRouter (Nov 2026); kept so historical ledger rows and any
  // stale MODEL_* env override still price instead of reading $0.
  'anthropic/claude-sonnet-4':          { provider: 'openrouter', in: 3.00,  out: 15.00, retired: true },
  'anthropic/claude-sonnet-4:thinking': { provider: 'openrouter', in: 3.00,  out: 15.00, retired: true },
  'anthropic/claude-opus-4':            { provider: 'openrouter', in: 15.00, out: 75.00, retired: true },
  'anthropic/claude-opus-4:thinking':   { provider: 'openrouter', in: 15.00, out: 75.00, retired: true },
  'anthropic/claude-haiku-4':           { provider: 'openrouter', in: 1.00,  out: 5.00, retired: true },

  // ─── OpenRouter — engine (Go) pipeline ───────────────────────────────
  // Engine's own pricing table lives at engine/internal/openrouter/cost.go;
  // keep these aligned with it (its computed cost arrives as costUsdOverride,
  // so a drift here only affects registry-priced fallbacks, not totals).
  'google/gemini-3-flash-preview':  { provider: 'openrouter', in: 0.50,  out: 3.00 }, // step 4; live catalogue 2026-11-18 (was 0.15/0.60)
  'openai/gpt-5.4-nano':            { provider: 'openrouter', in: 0.20,  out: 1.25 }, // steps 0 (since 2026-12), 2c, 5b
  'xiaomi/mimo-v2.6-flash':         { provider: 'openrouter', in: 0.14,  out: 0.28 }, // eval/override option for step 0 (not a default)
  'xiaomi/mimo-v2-flash':           { provider: 'openrouter', in: 0.10,  out: 0.40, retired: true }, // deprecated on OpenRouter; historical rows only
  'xiaomi/mimo-v2.5':               { provider: 'openrouter', in: 0.40,  out: 2.00, retired: true }, // retired 2026-12 (zero endpoints); historical rows only
  'anthropic/claude-haiku-4-5':     { provider: 'openrouter', in: 0.80,  out: 4.00, retired: true }, // retired; historical rows only

  // ─── OpenRouter — audits + tracker analyzer + pipeline brains (Node/Go) ──
  // Kimi K2.5: engine steps 1b/6, the content audit and the tracker analyzer
  // (auditModels.js), reasoning off. Catalogue $0.50/$2.50 (SiliconFlow);
  // Azure/Bedrock routes bill $0.60/$3.00, so callers book OpenRouter's own
  // usage.cost where the response carries it.
  'moonshotai/kimi-k2.5':           { provider: 'openrouter', in: 0.50,  out: 2.50 },
  'moonshotai/kimi-k2.6':           { provider: 'openrouter', in: 0.65,  out: 3.41 }, // second in the audit list; engine Kimi fallback
  'deepseek/deepseek-v4-flash':     { provider: 'openrouter', in: 0.09,  out: 0.18 }, // third in the audit list; engine Kimi last fallback
  // Kimi K2 (0905): retired 2026-12 (zero endpoints); historical rows only.
  'moonshotai/kimi-k2-0905':        { provider: 'openrouter', in: 0.60,  out: 2.50, retired: true },

  // ─── Native providers — engine (Go) optional routes ──────────────────
  // DeepInfra (DEEPINFRA_KIMI_MODEL, default Kimi-K2.6 since 2026-12; K2.5
  // deprecated there 2026-09-07) and DeepSeek-direct (DEEPSEEK_MODEL, default
  // deepseek-flash, booked at the PEAK rate). The engine prices these itself
  // (cost.go) and sends the figure as costUsdOverride; these entries keep a
  // zero-cost engine row from reading as unknown.
  'moonshotai/Kimi-K2.6':           { provider: 'deepinfra',  in: 0.75,  out: 3.50 },
  'moonshotai/Kimi-K2.5':           { provider: 'deepinfra',  in: 0.55,  out: 2.20, retired: true }, // deprecated; historical rows only
  'deepseek-flash':                 { provider: 'deepseek',   in: 0.30,  out: 1.20 },
  'deepseek-v4-flash':              { provider: 'deepseek',   in: 0.30,  out: 1.20 }, // legacy name → deepseek-flash
  // DEEPSEEK_MODEL override option. DeepSeek pricing page 2026-12-18:
  // $0.66/$1.98 off-peak, $1.32/$3.96 peak; booked at PEAK like flash.
  'deepseek-v4-pro':                { provider: 'deepseek',   in: 1.32,  out: 3.96 },
  // Legacy alias of V4 Flash; off DeepSeek's pricing page since its
  // 2026-07-24 deprecation. Kept so an old DEEPSEEK_MODEL value still prices.
  'deepseek-chat':                  { provider: 'deepseek',   in: 0.30,  out: 1.20, retired: true },

  // ─── Direct provider APIs — AI Tracker (Node) + SEO engine AI search ──
  // OpenAI shuts gpt-4o-mini and gpt-4.1-mini down 2027-01-14 and names
  // gpt-6-luna as the replacement. gpt-5.6-luna is the tracker fallback.
  // Both are reasoning models (no temperature; max_completion_tokens).
  'gpt-6-luna':                     { provider: 'openai',     in: 0.10,  out: 0.50 },
  'gpt-5.6-luna':                   { provider: 'openai',     in: 0.20,  out: 1.20 },
  'gpt-4o-mini':                    { provider: 'openai',     in: 0.15,  out: 0.60 }, // EOL 2027-01-14
  'gpt-4o-mini-search-preview':     { provider: 'openai',     in: 0.15,  out: 0.60, retired: true }, // retired by OpenAI; historical rows only
  'gpt-4.1-mini':                   { provider: 'openai',     in: 0.40,  out: 1.60 }, // EOL 2027-01-14
  'gemini-2.5-flash-lite':          { provider: 'google',     in: 0.10,  out: 0.40 },
  'sonar':                          { provider: 'perplexity', in: 1.00,  out: 1.00 }, // + request fee, not modeled
  // Claude Haiku 5.5 on the Anthropic API (dash form is Anthropic's id).
  // $0.10/$0.50 for prompts up to 100K tokens; a tracker call never gets
  // past that. Thinking must be disabled by the caller (tracker2 lane).
  'claude-haiku-5-5':               { provider: 'anthropic',  in: 0.10,  out: 0.50 },
  'claude-haiku-4-5-20251001':      { provider: 'anthropic',  in: 1.00,  out: 5.00 },

  // ─── DataForSEO (per request, not per token) ─────────────────────────
  // Price 0 on purpose: DataForSEO reports the billed cost of each request in
  // its response, and callers book that (costUsdOverride / ledger fees).
  // Registered so those rows are not flagged unknownModel.
  'dataforseo/ai_overview':         { provider: 'dataforseo', in: 0, out: 0 },
  'dataforseo/ai_mode':             { provider: 'dataforseo', in: 0, out: 0 },
  'dataforseo/llm_scraper':         { provider: 'dataforseo', in: 0, out: 0 },
  'dataforseo/llm_scraper/chat_gpt': { provider: 'dataforseo', in: 0, out: 0 },
  'dataforseo/llm_scraper/gemini':  { provider: 'dataforseo', in: 0, out: 0 },
};

/**
 * Normalize a model id to a registry key. Tries exact match, then strips a
 * `:thinking`-style suffix, then strips the `provider/` prefix, then (last)
 * a dated snapshot suffix. Returns the matched key or null.
 */
function resolveKey(modelId) {
  if (!modelId || typeof modelId !== 'string') return null;
  if (MODELS[modelId]) return modelId;
  const key = resolveUndated(modelId);
  if (key) return key;
  // OpenRouter reports the dated canonical slug of the model that answered
  // (google/gemini-3.5-flash-lite-20260721, moonshotai/kimi-k2.5-0127) and
  // OpenAI a dated snapshot (gpt-4.1-mini-2025-04-14): price them as the
  // undated id. Tried only after every exact/normalized match failed, so a
  // registered dated id (claude-haiku-4-5-20251001, kimi-k2-0905) wins.
  const undated = stripDateSuffix(modelId);
  return undated && undated !== modelId ? resolveUndated(undated) : null;
}

/** Strip a trailing -YYYYMMDD, -YYYY-MM-DD or -MMDD date suffix (null if none). */
function stripDateSuffix(modelId) {
  const m = /^(.*?)-(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{4})$/.exec(modelId.split(':')[0]);
  return m ? m[1] : null;
}

function resolveUndated(modelId) {
  if (MODELS[modelId]) return modelId;

  const noSuffix = modelId.split(':')[0];
  if (MODELS[noSuffix]) return noSuffix;

  // strip provider prefix: 'google/gemini-2.5-flash' → 'gemini-2.5-flash'
  const bare = noSuffix.includes('/') ? noSuffix.slice(noSuffix.indexOf('/') + 1) : noSuffix;
  if (MODELS[bare]) return bare;

  // last resort: match any key whose bare suffix equals this bare id
  for (const key of Object.keys(MODELS)) {
    const keyBare = key.split(':')[0].includes('/')
      ? key.split(':')[0].slice(key.split(':')[0].indexOf('/') + 1)
      : key.split(':')[0];
    if (keyBare === bare) return key;
  }
  return null;
}

/**
 * Compute the USD cost of one LLM call.
 * @param {string} modelId
 * @param {number} tokensIn
 * @param {number} tokensOut
 * @param {{ images?: number }} [opts] - for per-image (flat) models, number of images (default 1 if flat model)
 * @returns {{ costUsd: number, provider: string|null, resolved: string|null, known: boolean }}
 */
function costFor(modelId, tokensIn = 0, tokensOut = 0, opts = {}) {
  const key = resolveKey(modelId);
  if (!key) {
    return { costUsd: 0, provider: null, resolved: null, known: false };
  }
  const m = MODELS[key];
  let costUsd;
  if (m.flat != null && (opts.images != null || (!tokensIn && !tokensOut))) {
    // per-image billing (image models). Default to 1 image when unspecified.
    const images = opts.images != null ? opts.images : 1;
    costUsd = m.flat * images;
  } else {
    // Images charged against a model with no flat price would silently record
    // $0 AND report known:true — a drifted image role (the engine reports
    // whatever models.json resolved) would under-report COGS with no alarm.
    // Report it as unknown so the ledger's existing unknown-model warning
    // fires instead of booking a confident zero.
    if (opts.images) {
      return { costUsd: 0, provider: m.provider, resolved: key, known: false };
    }
    costUsd = (tokensIn / 1e6) * (m.in || 0) + (tokensOut / 1e6) * (m.out || 0);
  }
  return { costUsd, provider: m.provider, resolved: key, known: true };
}

module.exports = { MODELS, resolveKey, costFor, stripDateSuffix };
