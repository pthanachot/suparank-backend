/**
 * vendorFees: the backend's one table of per-request vendor fees, and the PURE
 * helpers that read a vendor response and say which fees it incurred.
 *
 * Why it exists (pricing launch, SPEC T5 / contract K7): the cost ledger priced
 * tokens only. Every web search, grounding call, Perplexity request fee,
 * DataForSEO task and Serper credit was invisible, so the ledger saw about a
 * third of a tracker refresh. Callers now pass `fees` to costLedgerService.record
 * and costUsd = token cost + sum(fees.usd) (unless a costUsdOverride is given).
 *
 * Fee item shape (K7): { vendor, kind, units, unitUsd, usd }.
 *
 * Names and defaults mirror the SEO engine's AI_COST_* table
 * (engine/internal/aisearch/runstate.go) so both repos read the same env. The
 * ChatGPT search price is the non-preview `web_search` tool ($10 per 1k calls),
 * not the engine's older $0.025 preview rate.
 *
 * Decisions (SPEC T5 defaults):
 *  - Gemini grounding is booked at the list $0.035 per grounded prompt, always.
 *    The free 1,500 per day are shared by every service on the key, so no one
 *    caller can know whether a call was free. Rows carry freeQuotaEligible.
 *  - OpenRouter's card fee (x1.055) applies only where a LIST price was used
 *    (registry-priced OpenRouter rows); a cost OpenRouter reported is booked
 *    as reported.
 *
 * Everything here is pure: no I/O, no Mongo. Env is read on each call (cheap),
 * so a Railway variable change applies on the next request and tests can set
 * process.env directly.
 */

const { MODELS, resolveKey } = require('./modelRegistry');

// USD. `env` overrides the default when it parses as a finite number >= 0
// (the multiplier must be >= 1). Junk values are ignored, never fatal.
const FEES = Object.freeze({
  openaiWebSearchPerCall: { usd: 0.010, env: 'AI_COST_CHATGPT_SEARCH_PER_CALL' },
  // OpenAI bills a fixed block of search-content input tokens per web_search
  // call on these models, at the model's own input rate.
  openaiSearchBlockTokens: { qty: 8000, env: 'AI_COST_CHATGPT_SEARCH_BLOCK_TOKENS', models: ['gpt-4o-mini', 'gpt-4.1-mini'] },
  geminiGroundingPerPrompt: { usd: 0.035, env: 'AI_COST_GEMINI_PER_CALL' },
  claudeWebSearchPerCall: { usd: 0.010, env: 'AI_COST_CLAUDE_SEARCH_PER_CALL' },
  perplexityRequest: { usd: 0.005, env: 'AI_COST_PERPLEXITY_PER_CALL' },
  serperPerCredit: { usd: 0.001, env: 'AI_COST_SERPER_PER_CREDIT' },
  scrappeyPerRequest: { usd: 0.0011, env: 'AI_COST_SCRAPPEY_PER_REQUEST' },
  // Fallback only: a DataForSEO response normally carries its own `cost`.
  dataforseoLabsTask: { usd: 0.012, env: 'AI_COST_DATAFORSEO_LABS_TASK' },
  dataforseoLabsItem: { usd: 0.00012, env: 'AI_COST_DATAFORSEO_LABS_ITEM' },
  openrouterFeeMultiplier: { factor: 1.055, env: 'AI_COST_OPENROUTER_FEE_MULTIPLIER' },
});

/** Engines whose tracker search goes straight to the vendor API (cost guard + default fees). */
const SEARCH_ENGINES = Object.freeze(['chatgpt', 'gemini', 'claude', 'perplexity']);

function envNumber(name) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * The live value of one table entry: its env override when valid, else the
 * default. Returns the USD price, the token quantity, or the multiplier,
 * whichever the entry defines.
 */
function fee(name) {
  const entry = FEES[name];
  if (!entry) throw new Error(`vendorFees: unknown fee "${name}"`);
  const override = envNumber(entry.env);
  if ('factor' in entry) return override != null && override >= 1 ? override : entry.factor;
  if ('qty' in entry) return override != null && override >= 0 ? Math.round(override) : entry.qty;
  return override != null && override >= 0 ? override : entry.usd;
}

function clampNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** One fee line in the K7 shape. usd = units x unitUsd, both clamped to finite >= 0. */
function feeItem(vendor, kind, units, unitUsd) {
  const u = clampNum(units);
  const p = clampNum(unitUsd);
  return { vendor: String(vendor || ''), kind: String(kind || ''), units: u, unitUsd: p, usd: u * p };
}

/**
 * Normalize caller-supplied fees for storage: drop non-objects, clamp every
 * number, recompute usd when it is missing or not a finite >= 0 number.
 * Accepts the K7 shape and the older { kind, qty, unitUsd } draft shape.
 */
function normalizeFees(fees) {
  if (!Array.isArray(fees)) return [];
  const out = [];
  for (const f of fees) {
    if (!f || typeof f !== 'object') continue;
    const units = clampNum(f.units != null ? f.units : f.qty);
    const unitUsd = clampNum(f.unitUsd);
    // null / '' / absent mean "not given": recompute from units x unitUsd
    // (Number(null) and Number('') are 0, which would drop the fee).
    const given = f.usd == null || (typeof f.usd === 'string' && f.usd.trim() === '') ? NaN : Number(f.usd);
    const usd = Number.isFinite(given) && given >= 0 ? given : units * unitUsd;
    out.push({ vendor: String(f.vendor || '').slice(0, 40), kind: String(f.kind || '').slice(0, 60), units, unitUsd, usd });
  }
  return out;
}

/** Sum of fee usd, 0 for anything that is not a fee list. */
function sumFees(fees) {
  return normalizeFees(fees).reduce((s, f) => s + f.usd, 0);
}

/** Registry input price per token for a model, or 0 when the model is unknown. */
function inputUsdPerToken(model) {
  const key = resolveKey(model);
  const m = key ? MODELS[key] : null;
  return m && Number.isFinite(m.in) ? m.in / 1e6 : 0;
}

function bareModel(model) {
  const s = String(model || '');
  return s.includes('/') ? s.slice(s.indexOf('/') + 1) : s;
}

// ─── Extractors ──────────────────────────────────────────────────────────
// Each takes the raw vendor response and returns
//   { fees: FeeItem[], reportedUsd: number|null, estimated: boolean }
// `estimated` means the extractor assumed something (a call count, a list
// price where the vendor publishes none); the ledger row is then pricing
// 'estimate' and the cost report shows the share.

/**
 * OpenAI Responses API with the web_search tool: $0.01 per web_search_call
 * item, plus the fixed 8,000 search-content input tokens per call on
 * gpt-4o-mini and gpt-4.1-mini (billed at the model's input rate). When the
 * tool was sent but the output list is missing, one call is assumed.
 */
function openAiWebSearchFees(data, model, { toolSent = true } = {}) {
  const output = data && Array.isArray(data.output) ? data.output : null;
  let calls;
  let estimated = false;
  if (output) {
    calls = output.filter((it) => it && it.type === 'web_search_call' && it.status !== 'failed').length;
  } else {
    calls = toolSent ? 1 : 0;
    estimated = toolSent;
  }
  const fees = [];
  if (calls > 0) {
    fees.push(feeItem('openai', 'web_search', calls, fee('openaiWebSearchPerCall')));
    if (FEES.openaiSearchBlockTokens.models.includes(bareModel(model))) {
      fees.push(feeItem('openai', 'web_search_tokens', calls * fee('openaiSearchBlockTokens'), inputUsdPerToken(model)));
    }
  }
  return { fees, reportedUsd: null, estimated };
}

/**
 * Gemini grounding with Google Search: billed per grounded PROMPT (not per
 * query) when the answer has at least one grounding source. List price,
 * always (decision D1): the free daily quota is shared across services.
 */
function geminiGroundingFees(data) {
  const meta = data && Array.isArray(data.candidates) && data.candidates[0] ? data.candidates[0].groundingMetadata : null;
  const grounded = !!meta && (
    (Array.isArray(meta.groundingChunks) && meta.groundingChunks.length > 0)
    || (Array.isArray(meta.webSearchQueries) && meta.webSearchQueries.length > 0)
  );
  return {
    fees: grounded ? [feeItem('google', 'grounding', 1, fee('geminiGroundingPerPrompt'))] : [],
    reportedUsd: null,
    estimated: false,
    freeQuotaEligible: grounded,
  };
}

/**
 * Claude web search: $0.01 per search, reported in
 * usage.server_tool_use.web_search_requests. Without that field, count the
 * server_tool_use blocks named web_search minus the searches that errored
 * (a failed search is not billed).
 */
function claudeWebSearchFees(data) {
  const reported = data && data.usage && data.usage.server_tool_use ? Number(data.usage.server_tool_use.web_search_requests) : NaN;
  let n;
  let estimated = false;
  if (Number.isFinite(reported) && reported >= 0) {
    n = Math.round(reported);
  } else {
    const blocks = data && Array.isArray(data.content) ? data.content : [];
    const used = blocks.filter((b) => b && b.type === 'server_tool_use' && b.name === 'web_search').length;
    const failed = blocks.filter((b) => b && b.type === 'web_search_tool_result' && b.content && b.content.type === 'web_search_tool_result_error').length;
    n = Math.max(0, used - failed);
    estimated = !data || !Array.isArray(data.content);
  }
  return { fees: n > 0 ? [feeItem('anthropic', 'web_search', n, fee('claudeWebSearchPerCall'))] : [], reportedUsd: null, estimated };
}

/** A cost a vendor reported: a number, or an object with total_cost. null when absent or invalid. */
function readReportedCost(raw) {
  let v = raw;
  if (v && typeof v === 'object') v = v.total_cost;
  const n = Number(v);
  return v != null && v !== '' && Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Perplexity Sonar: usage.cost (number, or { total_cost }) when the vendor
 * reports it; else the request fee (list $0.005), marked estimated because
 * the reformulated Sonar billing is not published (decision D2).
 */
function perplexityFees(data) {
  const reportedUsd = readReportedCost(data && data.usage ? data.usage.cost : null);
  if (reportedUsd != null) return { fees: [], reportedUsd, estimated: false };
  return { fees: [feeItem('perplexity', 'request', 1, fee('perplexityRequest'))], reportedUsd: null, estimated: true };
}

/** OpenRouter usage.cost (credits = USD) when present, booked as reported. */
function openRouterReportedCost(data) {
  const reportedUsd = readReportedCost(data && data.usage ? data.usage.cost : null);
  return { fees: [], reportedUsd, estimated: false };
}

/**
 * The OpenRouter card fee as a fee line on a LIST-priced OpenRouter row:
 * tokenCostUsd x (multiplier - 1). Empty when the multiplier is 1.
 */
function openRouterCardFee(tokenCostUsd) {
  const extra = fee('openrouterFeeMultiplier') - 1;
  const base = clampNum(tokenCostUsd);
  return extra > 0 && base > 0 ? [feeItem('openrouter', 'card_fee', base, extra)] : [];
}

/**
 * DataForSEO: the response's top-level `cost` is the billed USD. Without it,
 * the Labs list price (task + per item), marked estimated.
 */
function dataForSeoFees(data, { items = 0 } = {}) {
  const reportedUsd = readReportedCost(data ? data.cost : null);
  if (reportedUsd != null) return { fees: [], reportedUsd, estimated: false };
  return {
    fees: [
      feeItem('dataforseo', 'labs_task', 1, fee('dataforseoLabsTask')),
      ...(items > 0 ? [feeItem('dataforseo', 'labs_item', items, fee('dataforseoLabsItem'))] : []),
    ],
    reportedUsd: null,
    estimated: true,
  };
}

/**
 * Serper: one credit for num <= 10, two above. A `credits` field on the
 * response wins when present.
 */
function serperFees(data, { num = 10 } = {}) {
  const reported = data ? Number(data.credits) : NaN;
  const hasReported = Number.isFinite(reported) && reported > 0;
  const credits = hasReported ? reported : (Number(num) > 10 ? 2 : 1);
  return { fees: [feeItem('serper', 'credit', credits, fee('serperPerCredit'))], reportedUsd: null, estimated: false };
}

/** Scrappey: a flat fee per request. */
function scrappeyFees(requests = 1) {
  return { fees: [feeItem('scrappey', 'request', requests, fee('scrappeyPerRequest'))], reportedUsd: null, estimated: false };
}

/**
 * The list fees one tracker SEARCH call is assumed to incur when its caller
 * passed none (recordTrackerCost before the per-engine extractors are wired):
 * one web search (ChatGPT, Claude), one grounded prompt (Gemini), one request
 * fee (Perplexity). Always estimated. Engines outside SEARCH_ENGINES get none
 * (the Google surfaces report their own DataForSEO cost).
 */
function defaultSearchFees(engine, model) {
  switch (engine) {
    case 'chatgpt': return { ...openAiWebSearchFees(null, model, { toolSent: true }), estimated: true };
    case 'gemini': return { fees: [feeItem('google', 'grounding', 1, fee('geminiGroundingPerPrompt'))], reportedUsd: null, estimated: true, freeQuotaEligible: true };
    case 'claude': return { fees: [feeItem('anthropic', 'web_search', 1, fee('claudeWebSearchPerCall'))], reportedUsd: null, estimated: true };
    case 'perplexity': return perplexityFees(null);
    default: return { fees: [], reportedUsd: null, estimated: false };
  }
}

module.exports = {
  FEES,
  SEARCH_ENGINES,
  fee,
  feeItem,
  normalizeFees,
  sumFees,
  readReportedCost,
  openAiWebSearchFees,
  geminiGroundingFees,
  claudeWebSearchFees,
  perplexityFees,
  openRouterReportedCost,
  openRouterCardFee,
  dataForSeoFees,
  serperFees,
  scrappeyFees,
  defaultSearchFees,
};
