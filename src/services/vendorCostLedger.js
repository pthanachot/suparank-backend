/**
 * vendorCostLedger: one-line ledger writers for vendor calls outside the AI
 * Tracker scan (pricing launch, SPEC T5 "ledger rows for keyword research,
 * prompt research and Sonar research").
 *
 * Each takes a ledger ctx { organizationId, workspaceId, userId, tier } (the
 * caller's tenant; a missing org or tier is resolved from the workspace), or
 * the Express request itself (see ctxFromReq), and
 * the raw vendor response, prices it with config/vendorFees.js, and writes
 * one AiCostLedger row. No ctx → no row (unit tests and callers without a
 * tenant), the same contract as aiTrackerScanEngine.recordTrackerCost.
 *
 * Fire-and-forget like costLedgerService.record: never throws, callers do not
 * await. Never puts user text (keywords, domains, prompts) in metadata: the
 * ledger survives erasure with its metadata reset, and counts are enough.
 */

const costLedger = require('./costLedgerService');
const vendorFees = require('../config/vendorFees');

/**
 * The ledger ctx of an Express request: org from the credit context, else the
 * workspace; the workspace from `workspace` or req.workspace; the user. The
 * tier is resolved by recordForWorkspace when absent.
 */
function ctxFromReq(req, workspace = null) {
  if (!req) return null;
  const ws = workspace || req.workspace || null;
  return {
    organizationId: (req.creditContext && req.creditContext.orgId) || (ws && ws.organizationId) || null,
    workspaceId: (ws && ws._id) || null,
    userId: (req.user && req.user.userId) || null,
  };
}

/**
 * A ctx, or an Express request turned into one. A request is recognised by
 * the fields a ctx never has (workspace, creditContext, user, headers).
 */
function asCtx(ctxOrReq) {
  if (!ctxOrReq || typeof ctxOrReq !== 'object') return null;
  const isReq = 'workspace' in ctxOrReq || 'creditContext' in ctxOrReq || 'user' in ctxOrReq || 'headers' in ctxOrReq;
  return isReq ? ctxFromReq(ctxOrReq) : ctxOrReq;
}

function write(ctxOrReq, row) {
  const ctx = asCtx(ctxOrReq);
  if (!ctx) return null;
  try {
    const p = {
      ...row,
      organizationId: ctx.organizationId || null,
      workspaceId: ctx.workspaceId || null,
      userId: ctx.userId || null,
      tier: ctx.tier || '',
    };
    const done = ctx.workspaceId && (!ctx.organizationId || !ctx.tier)
      ? costLedger.recordForWorkspace(p)
      : costLedger.record(p);
    return Promise.resolve(done).catch(() => null);
  } catch (e) {
    console.warn('[vendor-ledger] skipped:', e && e.message);
    return null;
  }
}

/** Items a DataForSEO Labs task returned (its per-item price), 0 when unknown. */
function dataForSeoItems(data) {
  const r = data && Array.isArray(data.tasks) && data.tasks[0] && Array.isArray(data.tasks[0].result) ? data.tasks[0].result[0] : null;
  const n = r ? Number(r.items_count != null ? r.items_count : (Array.isArray(r.items) ? r.items.length : 0)) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * One DataForSEO call. `endpoint` names it in the model id
 * ('labs/related_keywords' → model 'dataforseo/labs/related_keywords').
 * The response's own `cost` is booked when present (vendor_reported), else
 * the Labs list price (estimate).
 */
function recordDataForSeo(ctx, { endpoint, data, action = 'keyword', metadata = {} } = {}) {
  const items = dataForSeoItems(data);
  const x = vendorFees.dataForSeoFees(data, { items });
  return write(ctx, {
    action,
    model: `dataforseo/${endpoint}`,
    provider: 'dataforseo',
    ...(x.reportedUsd != null
      ? { costUsdOverride: x.reportedUsd, pricing: 'vendor_reported' }
      : { fees: x.fees, pricing: 'estimate' }),
    metadata: { ...metadata, items },
  });
}

/** One Serper search (1 credit for num <= 10). */
function recordSerper(ctx, { data, num = 10, action = 'keyword', metadata = {} } = {}) {
  const x = vendorFees.serperFees(data, { num });
  return write(ctx, {
    action,
    model: 'serper/search',
    provider: 'serper',
    fees: x.fees,
    pricing: x.estimated ? 'estimate' : 'registry',
    metadata,
  });
}

/**
 * Prompt research (AI Tracker "suggest prompts"): the OpenAI Responses call
 * with web_search (tokens + search fees), or the Chat Completions fallback
 * (tokens only). `api` is 'responses' or 'chat'.
 */
function recordPromptResearch(ctx, { api = 'responses', model = 'gpt-4o-mini', data } = {}) {
  const usage = (data && data.usage) || {};
  const tokensIn = api === 'chat' ? usage.prompt_tokens : usage.input_tokens;
  const tokensOut = api === 'chat' ? usage.completion_tokens : usage.output_tokens;
  const x = api === 'responses' ? vendorFees.openAiWebSearchFees(data, model, { toolSent: true }) : { fees: [], estimated: false };
  return write(ctx, {
    action: 'prompt_research',
    model,
    tokensIn: Number(tokensIn) || 0,
    tokensOut: Number(tokensOut) || 0,
    ...(x.fees.length && { fees: x.fees }),
    ...(x.estimated && { pricing: 'estimate' }),
    metadata: { api },
  });
}

/**
 * One writing-engine research call (a `research_usage` event: Sonar through
 * OpenRouter). The engine's cost_usd is OpenRouter's reported cost and is
 * booked as is. Without it: tokens at the registry list price (the card fee
 * is added by record) plus the $0.005 web search request fee, as an estimate.
 * A cached answer cost nothing and writes no row. Returns null when skipped.
 */
function recordResearchUsage(ctx, payload, { action = 'research', metadata = {} } = {}) {
  if (!payload || typeof payload !== 'object' || payload.cached === true) return null;
  const model = typeof payload.model === 'string' && payload.model ? payload.model.slice(0, 120) : 'perplexity/sonar';
  const reported = vendorFees.readReportedCost(payload.cost_usd);
  const clampTokens = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), 10_000_000) : 0;
  };
  return write(ctx, {
    action,
    model,
    tokensIn: clampTokens(payload.input_tokens),
    tokensOut: clampTokens(payload.output_tokens),
    ...(reported != null && reported > 0
      ? { costUsdOverride: reported, pricing: 'vendor_reported' }
      : { fees: [vendorFees.feeItem('openrouter', 'web_search', 1, vendorFees.fee('perplexityRequest'))], pricing: 'estimate' }),
    metadata: { ...metadata, call: Number.isFinite(Number(payload.call)) ? Number(payload.call) : null },
  });
}

/**
 * Cost entries an engine reported ({ step, model, cost, prompt_tokens,
 * completion_tokens }: the SEO engine's pipeline_steps / discover data_costs).
 * A priced entry books its cost as is (pricing 'engine'); an unpriced one
 * with tokens is priced from the registry; an entry with neither is skipped.
 * Returns the number of rows written.
 */
function recordEngineSteps(ctx, entries, { action = 'analyze', metadata = {} } = {}) {
  if (!ctx || !Array.isArray(entries)) return 0;
  let n = 0;
  for (const e of entries) {
    if (!e || typeof e !== 'object' || !e.model) continue;
    const cost = Number(e.cost);
    const priced = Number.isFinite(cost) && cost > 0;
    const tokensIn = Number(e.prompt_tokens) || 0;
    const tokensOut = Number(e.completion_tokens) || 0;
    if (!priced && !tokensIn && !tokensOut) continue;
    write(ctx, {
      action,
      model: String(e.model).slice(0, 120),
      tokensIn,
      tokensOut,
      ...(priced && { costUsdOverride: cost, pricing: 'engine' }),
      metadata: { ...metadata, step: String(e.step || '').slice(0, 60) },
    });
    n += 1;
  }
  return n;
}

module.exports = { recordDataForSeo, recordSerper, recordPromptResearch, recordResearchUsage, recordEngineSteps, dataForSeoItems, ctxFromReq };
