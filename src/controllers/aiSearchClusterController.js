'use strict';

/**
 * Topical Map API, called Search Clusters before (kc/SPEC-v3.md; v2 job model
 * kc/SPEC.md D4). Paths, field names and codes keep the old name. In the text
 * a person reads, a run is a "map" and a cluster is a "topic". Routes:
 * routes/aiSearchClusterRoutes.js.
 *
 *   GET    /:workspaceNumber/search-clusters/meta         getMeta
 *   GET    /:workspaceNumber/search-clusters              listRuns
 *   POST   /:workspaceNumber/search-clusters              createRun (202)
 *   GET    /:workspaceNumber/search-clusters/:runId       getRun
 *   GET    /:workspaceNumber/search-clusters/:runId/map   getRunMap (free)
 *   DELETE /:workspaceNumber/search-clusters/:runId       deleteRun
 *
 * Every read and write is scoped by req.workspace._id (set by
 * resolveWorkspaceWithRole), so another workspace's run id answers 404.
 * Response shapes are the frontend contract in
 * search-clusters/lib/types.ts (RunDetail, RunSummary, ClustersMeta).
 * 5xx bodies are generic: an error's own text never reaches the client.
 *
 * Billing (SPEC D3): the route's rc('clusteringRun') gate checks the balance;
 * createRun creates the run, then holds the price with creditService.preDeduct
 * (feature 'clusteringRun'; 15, or 20 with aiCheck). The runner settles the
 * hold when the run is done (15, +5 only when a live check came back) and
 * refunds it when the run fails. 402 and 503 delete the run first.
 */

const { domainToASCII } = require('node:url');
const AiSearchClusterRun = require('../models/AiSearchClusterRun');
const creditService = require('../services/creditService');
const tierService = require('../services/tierService');
const keywordService = require('../services/keywordService');
const brandProfile = require('../services/aiTrackerBrandProfile');
const runner = require('../services/aiSearchClusters/runner');
const runMap = require('../services/aiSearchClusters/map');
const { resolveCredits } = require('../config/creditRules');
const { COUNTRY_LOCALES, SUPPORTED_LANGUAGES } = require('../config/locales');
const { recordObservation } = require('./observeController');

const LOG = '[ai-search-clusters]';

const LIMITS = Object.freeze({
  topicMin: 2,
  topicMax: 120,
  promptMin: 3,
  promptMax: 200,
  maxPrompts: 10,
  listMax: 50,
  recentSearches: 8,
});

// Fields a client never sees (fencing token, ledger ids, billing internals).
const PRIVATE_FIELDS = '-runToken -creditTxId -creditAmount -tier -__v';
// The runs list needs counts, not page plans, summaries, answers or the pool.
const LIST_FIELDS = `${PRIVATE_FIELDS} -clusters.page -clusters.summary -clusters.answers -pool`;
// A run view never carries the pool (it is the runner's input only).
const VIEW_FIELDS = `${PRIVATE_FIELDS} -pool`;

const derive = () => runner.dep('derive');

const NOT_FOUND_BODY = Object.freeze({ error: 'Topical map not found', code: 'NOT_FOUND' });

// ─── Input helpers ─────────────────────────────────────────────────────────

const charCount = (s) => Array.from(s).length;

// Trim, drop control characters, collapse inner whitespace.
function cleanText(value) {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200d\u2060\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
}

const SUPPORTED_COUNTRY_NAMES = new Set(keywordService.SUPPORTED_COUNTRIES);
const LANGUAGE_LABELS = new Map(SUPPORTED_LANGUAGES.map((l) => [l.code, l.label]));
// Labs language overrides (keywordService.LABS_LANGUAGE_OVERRIDES): TW/HK use
// traditional characters, which the discover prompt should say.
const LANGUAGE_BY_COUNTRY = Object.freeze({ TW: 'Traditional Chinese', HK: 'Traditional Chinese' });

/**
 * The market a request names, KR history style ("US", "UK", "TH"); "GB" and
 * a supported display name ("United Kingdom") are accepted too. Resolved with
 * keywordService.resolveCountry and limited to the KR country list (China is
 * not served). Returns { countryCode, countryName, languageName } or null.
 */
function resolveMarket(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  let iso = null;
  if (/^[a-z]{2}$/i.test(value)) {
    iso = value.toUpperCase() === 'UK' ? 'GB' : value.toUpperCase();
  } else {
    const byName = Object.entries(COUNTRY_LOCALES).find(([, e]) => e.countryName.toLowerCase() === value.toLowerCase());
    iso = byName ? byName[0] : null;
  }
  const entry = iso ? COUNTRY_LOCALES[iso] : null;
  if (!entry || !SUPPORTED_COUNTRY_NAMES.has(entry.countryName)) return null;
  const cfg = keywordService.resolveCountry(entry.countryName);
  // resolveCountry falls back to the US for an unknown name: refuse that.
  if (!cfg || cfg.country !== iso) return null;
  return {
    countryCode: iso === 'GB' ? 'UK' : iso,
    countryName: entry.countryName,
    languageName: LANGUAGE_BY_COUNTRY[iso] || LANGUAGE_LABELS.get(cfg.languageCode) || 'English',
  };
}

const invalid = (res, field, error) => res.status(400).json({ error, code: 'VALIDATION', field });

const BRAND_DOMAIN_ERROR = 'Enter a website like example.com.';
const PUBLIC_SUFFIX_ERROR = 'Enter your full website, like example.co.uk.';

// Common second-level public suffixes ("co.uk", "com.au", "co.th"): the
// country code TLDs register names one level below these.
const SECOND_LEVEL_SUFFIX_RE = /^(?:co|com|net|org|gov|ac|edu|or|ne|go|in|mil|ltd|plc|sch|nic)\.[a-z]{2}$/;

/**
 * True for a bare public suffix such as "co.uk", "com.au" or "co.th" (review
 * F7). Brand matching is by suffix, so such a "site" would mark every
 * citation under that country domain as the user's own. A two-label host
 * under a country code is checked against the common second-level suffixes
 * and the sitemap crawler's list (registrableDomain keeps a third label only
 * under a known two-level suffix).
 */
function isBarePublicSuffix(host) {
  const labels = host.split('.');
  if (labels.length !== 2 || !/^[a-z]{2}$/.test(labels[1])) return false;
  if (SECOND_LEVEL_SUFFIX_RE.test(host)) return true;
  try {
    const { registrableDomain } = require('../services/sitemapCrawlerService');
    return registrableDomain(`x.${host}`) === `x.${host}`;
  } catch {
    return false;
  }
}

/**
 * A brand domain as typed → { host } (bare ASCII host, '' when empty) or
 * { error }. An international name is stored in its ASCII (punycode) form,
 * the form citation hosts come in (review F5).
 */
function readBrandDomain(value) {
  const typed = brandProfile.normalizeDomainInput(value);
  if (!typed) return { host: '' };
  let host = typed;
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(typed)) {
    // Letters, marks, digits, dots and hyphens only: domainToASCII would
    // quietly cut "bücher.de/<x>" down to a host.
    if (!/^[\p{L}\p{M}\p{N}.-]+$/u.test(typed)) return { error: BRAND_DOMAIN_ERROR };
    try { host = domainToASCII(typed); } catch { host = ''; }
  }
  if (!host || !brandProfile.isValidHost(host)) return { error: BRAND_DOMAIN_ERROR };
  if (isBarePublicSuffix(host)) return { error: PUBLIC_SUFFIX_ERROR };
  return { host };
}

/**
 * The create body, validated. Returns { value } or { field, error }.
 */
function readCreateBody(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};

  const topic = cleanText(b.topic);
  if (!topic || charCount(topic) < LIMITS.topicMin || charCount(topic) > LIMITS.topicMax || !/[\p{L}\p{N}]/u.test(topic)) {
    return { field: 'topic', error: `Enter a topic between ${LIMITS.topicMin} and ${LIMITS.topicMax} characters.` };
  }

  const market = resolveMarket(b.countryCode);
  if (!market) return { field: 'countryCode', error: 'Choose a supported market.' };

  let brandDomain = null;
  if (b.brandDomain !== undefined && b.brandDomain !== null && b.brandDomain !== '') {
    if (typeof b.brandDomain !== 'string') return { field: 'brandDomain', error: BRAND_DOMAIN_ERROR };
    const read = readBrandDomain(b.brandDomain);
    if (read.error) return { field: 'brandDomain', error: read.error };
    brandDomain = read.host || null;
  }

  let prompts = [];
  if (b.prompts !== undefined && b.prompts !== null) {
    if (!Array.isArray(b.prompts)) return { field: 'prompts', error: 'Send your prompts as a list.' };
    const seen = new Set();
    for (const raw of b.prompts) {
      const p = cleanText(raw);
      if (p === null) return { field: 'prompts', error: 'Each prompt must be text.' };
      if (!p) continue;
      if (charCount(p) < LIMITS.promptMin || charCount(p) > LIMITS.promptMax) {
        return { field: 'prompts', error: `Each prompt needs ${LIMITS.promptMin} to ${LIMITS.promptMax} characters.` };
      }
      const key = p.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      prompts.push(p);
    }
    if (prompts.length > LIMITS.maxPrompts) {
      return { field: 'prompts', error: `Add up to ${LIMITS.maxPrompts} prompts.` };
    }
  }
  prompts = prompts.slice(0, LIMITS.maxPrompts);

  // The optional live ChatGPT check (+aiCheckCost). A boolean only; asking
  // for it while no check engine is configured is refused, never silently
  // dropped (the user would pay for nothing) nor silently billed.
  let aiCheck = false;
  if (b.aiCheck !== undefined && b.aiCheck !== null) {
    if (typeof b.aiCheck !== 'boolean') return { field: 'aiCheck', error: 'Send aiCheck as true or false.' };
    aiCheck = b.aiCheck;
  }
  const engines = readCheckEngines(b, aiCheck);
  if (engines.error) return engines;
  if (aiCheck && (b.checkEngines === undefined || b.checkEngines === null) && engines.value.length === 0) {
    return { field: 'aiCheck', error: 'The live ChatGPT check is not available right now. Run without it.' };
  }

  return { value: { topic, ...market, brandDomain, prompts, aiCheck: engines.value.length > 0, checkEngines: engines.value } };
}

/** evidence.engineOptions(), [] on error. */
function engineOptions() {
  try {
    const ev = runner.dep('evidence');
    if (typeof ev.engineOptions === 'function') {
      const list = ev.engineOptions();
      if (Array.isArray(list)) return list;
    }
    // Before v4 evidence: ChatGPT only.
    return [{ id: 'chatgpt', label: 'ChatGPT', credits: 5, available: checkAvailable() }];
  } catch {
    return [];
  }
}

/**
 * body.checkEngines (v4) or the v3 aiCheck flag → { value: EngineId[] } in
 * CHECK_ENGINES order, or { field: 'checkEngines', error }. An unknown or
 * unavailable engine is refused, never dropped.
 */
function readCheckEngines(b, aiCheck) {
  const options = engineOptions();
  if (b.checkEngines === undefined || b.checkEngines === null) {
    if (!aiCheck) return { value: [] };
    const gpt = options.find((o) => o.id === 'chatgpt');
    return { value: gpt && gpt.available === true ? ['chatgpt'] : [] };
  }
  if (!Array.isArray(b.checkEngines) || b.checkEngines.length > 12) {
    return { field: 'checkEngines', error: 'Send the AI engines as a list.' };
  }
  const want = new Set();
  for (const id of b.checkEngines) {
    const o = typeof id === 'string' ? options.find((x) => x.id === id) : null;
    if (!o) return { field: 'checkEngines', error: 'Choose AI engines from the list.' };
    if (o.available !== true) return { field: 'checkEngines', error: `${o.label} is not available right now. Untick it and try again.` };
    want.add(o.id);
  }
  return { value: options.map((o) => o.id).filter((id) => want.has(id)) };
}

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const MORE_COUNT = Object.freeze({ min: 1, max: 8, default: 3 });
/** Kept plus new pages in one "more" run (runner MAX_MORE_CLUSTERS). */
const MAX_MORE_PAGES = 18;

/**
 * A more / drill body, checked against its parent run. Returns { value } (the
 * run fields to create), or { status, body } to answer with.
 */
async function readChildBody(body, ws, mode) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const bad = (field, error) => ({ status: 400, body: { error, code: 'VALIDATION', field } });
  if (typeof b.parentRunId !== 'string' || !OBJECT_ID_RE.test(b.parentRunId)) {
    return { status: 404, body: { ...NOT_FOUND_BODY } };
  }
  const parent = await AiSearchClusterRun.findOne({ _id: b.parentRunId, workspaceId: ws._id })
    .select('topic countryCode countryName languageName brandDomain userPrompts status clusters.id clusters.keyword')
    .lean();
  if (!parent) return { status: 404, body: { ...NOT_FOUND_BODY } };
  if (parent.status !== 'done') {
    return { status: 409, body: { error: 'This map has not finished yet. Try again when it is done.', code: 'PARENT_NOT_DONE' } };
  }
  const ids = new Set((parent.clusters || []).map((c) => c.id));

  let aiCheck = false;
  if (b.aiCheck !== undefined && b.aiCheck !== null) {
    if (typeof b.aiCheck !== 'boolean') return bad('aiCheck', 'Send aiCheck as true or false.');
    aiCheck = b.aiCheck;
  }
  const engines = readCheckEngines(b, aiCheck);
  if (engines.error) return bad(engines.field, engines.error);
  // Asking for the check while no engine can run it is refused, never dropped.
  if (aiCheck && (b.checkEngines === undefined || b.checkEngines === null) && engines.value.length === 0) {
    return bad('aiCheck', 'The live ChatGPT check is not available right now. Run without it.');
  }
  const common = {
    countryCode: parent.countryCode,
    countryName: parent.countryName,
    languageName: parent.languageName || 'English',
    brandDomain: parent.brandDomain || null,
    aiCheck: engines.value.length > 0,
    checkEngines: engines.value,
    mode,
    parentRunId: parent._id,
  };

  if (mode === 'more') {
    if (!Array.isArray(b.keepClusterIds) || b.keepClusterIds.length === 0) {
      return bad('keepClusterIds', 'Choose at least one topic to keep.');
    }
    const keep = [];
    for (const id of b.keepClusterIds) {
      if (typeof id !== 'string' || !ids.has(id)) return bad('keepClusterIds', 'Choose topics from this map.');
      if (!keep.includes(id)) keep.push(id);
    }
    const count = b.count === undefined || b.count === null ? MORE_COUNT.default : b.count;
    if (!Number.isInteger(count) || count < MORE_COUNT.min || count > MORE_COUNT.max) {
      return bad('count', `Find between ${MORE_COUNT.min} and ${MORE_COUNT.max} new topics.`);
    }
    // Kept plus new pages must fit in one plan, so no paid new page is cut.
    // Owner decision: one message, field count.
    if (keep.length + count > MAX_MORE_PAGES) {
      return bad('count', `A map can hold up to ${MAX_MORE_PAGES} topics. Keep fewer topics or find fewer new ones.`);
    }
    return {
      value: {
        ...common,
        topic: parent.topic,
        prompts: Array.isArray(parent.userPrompts) ? parent.userPrompts : [],
        keepClusterIds: keep,
        moreCount: count,
      },
    };
  }

  // drill
  if (typeof b.parentClusterId !== 'string' || !ids.has(b.parentClusterId)) {
    return bad('parentClusterId', 'Choose a topic from this map.');
  }
  const page = parent.clusters.find((c) => c.id === b.parentClusterId);
  let topic;
  if (b.topic !== undefined && b.topic !== null && b.topic !== '') {
    topic = cleanText(b.topic);
    if (!topic || charCount(topic) < LIMITS.topicMin || charCount(topic) > LIMITS.topicMax || !/[\p{L}\p{N}]/u.test(topic)) {
      return bad('topic', `Enter a topic between ${LIMITS.topicMin} and ${LIMITS.topicMax} characters.`);
    }
  } else {
    topic = cleanText(page.keyword || '') || '';
    if (charCount(topic) < LIMITS.topicMin) return bad('topic', `Enter a topic between ${LIMITS.topicMin} and ${LIMITS.topicMax} characters.`);
    topic = Array.from(topic).slice(0, LIMITS.topicMax).join('');
  }
  return { value: { ...common, topic, prompts: [], parentClusterId: b.parentClusterId } };
}

/** The create body's mode, or null when it is not one. */
function modeOf(body) {
  const m = body && typeof body === 'object' ? body.mode : undefined;
  if (m === undefined || m === null || m === '') return 'new';
  return m === 'new' || m === 'more' || m === 'drill' ? m : null;
}

/** True when the live check can run (evidence.aiCheckAvailable). Never throws. */
function checkAvailable() {
  try {
    return runner.dep('evidence').aiCheckAvailable() === true;
  } catch {
    return false;
  }
}

const isDuplicateKey = (e) => !!e && (e.code === 11000 || e.code === 11001 || /E11000/.test(String(e.message || '')));

async function activeRunId(workspaceId) {
  const row = await AiSearchClusterRun.findOne({ workspaceId, active: true }).select('_id').lean();
  return row ? String(row._id) : null;
}

const RUN_IN_PROGRESS_ERROR = 'A map is already being built in this workspace. Open it to follow its progress.';

// ─── GET /meta ─────────────────────────────────────────────────────────────

/**
 * The composer's site prefill (SPEC Addendum A4; review F6, ASC-5, F7):
 *  1. the workspace's AI Tracker monitor domain (its oldest monitor), the
 *     site the workspace already tracks in AI answers;
 *  2. else the workspace's site (trackerSeriesService.resolveSiteDomain). A
 *     URL-prefix property on a subdomain (https://blog.acme.com/) gives its
 *     registrable domain (acme.com): brand matching counts subdomains, so
 *     the main site's citations then count too.
 * null when neither gives a valid host. Only a prefill: createRun never
 * applies it (no brandDomain on POST means no brand). Never throws.
 */
async function prefillBrandDomain(workspaceId) {
  try {
    const tracker = await require('../models/AiTracker')
      .findOne({ workspaceId, domain: { $nin: [null, ''] } })
      .sort({ createdAt: 1 })
      .select('domain')
      .lean();
    const read = tracker ? readBrandDomain(tracker.domain) : { host: '' };
    if (read.host) return read.host;
  } catch (e) {
    console.warn(`${LOG} monitor domain lookup failed:`, e && e.message);
  }
  try {
    const site = await require('../services/trackerSeriesService').resolveSiteDomain(workspaceId);
    if (!site) return null;
    let host = site;
    try {
      host = require('../services/sitemapCrawlerService').registrableDomain(site) || site;
    } catch { host = site; }
    const read = readBrandDomain(host);
    if (read.host) return read.host;
    const asIs = readBrandDomain(site);
    return asIs.host || null;
  } catch (e) {
    console.warn(`${LOG} site domain lookup failed:`, e && e.message);
    return null;
  }
}

/** Active, unlocked AI Tracker prompts of the workspace (what gather offers a run). 0 on error. */
async function countTrackedPrompts(workspaceId) {
  try {
    const trackers = await require('../models/AiTracker').find({ workspaceId }).select('_id').lean();
    if (!trackers.length) return 0;
    return await require('../models/AiTrackerPrompt').countDocuments({
      trackerId: { $in: trackers.map((t) => t._id) },
      active: true,
      locked: { $ne: true },
    });
  } catch (e) {
    console.warn(`${LOG} tracked prompt count failed:`, e && e.message);
    return 0;
  }
}

/** The 8 newest unlocked Keyword Research searches of the workspace (types.ts RecentSearch). [] on error. */
async function recentKrSearches(workspaceId) {
  try {
    const rows = await require('../models/KeywordResearchHistory')
      .find({ workspaceId, locked: { $ne: true } })
      .sort({ searchedAt: -1 })
      .limit(LIMITS.recentSearches * 2)
      .select('seedKeyword country searchedAt')
      .lean();
    const out = [];
    for (const r of rows) {
      const market = resolveMarket(r.country || 'US');
      if (!market || typeof r.seedKeyword !== 'string' || !r.seedKeyword.trim()) continue;
      const at = r.searchedAt ? new Date(r.searchedAt) : null;
      out.push({
        topic: r.seedKeyword,
        countryCode: market.countryCode,
        countryName: market.countryName,
        searchedAt: at && !Number.isNaN(at.getTime()) ? at.toISOString() : new Date(0).toISOString(),
      });
      if (out.length >= LIMITS.recentSearches) break;
    }
    return out;
  } catch (e) {
    console.warn(`${LOG} recent searches lookup failed:`, e && e.message);
    return [];
  }
}

async function getMeta(req, res) {
  try {
    const ws = req.workspace;
    let tier = '';
    try {
      if (ws.organizationId) tier = (await tierService.getOrgTierConfig(ws.organizationId)).tier || '';
    } catch { /* the list price still answers */ }

    let creditCost = 0;
    let aiCheckCost = 0;
    try {
      creditCost = resolveCredits('clusteringRun', { tier, mode: 'new', checkEngines: [] });
      aiCheckCost = Math.max(0, resolveCredits('clusteringRun', { tier, aiCheck: true }) - creditCost);
    } catch (e) {
      console.error(`${LOG} price lookup failed:`, e && e.message);
    }

    const [brandDomain, trackedPrompts, recentSearches, active] = await Promise.all([
      prefillBrandDomain(ws._id),
      countTrackedPrompts(ws._id),
      recentKrSearches(ws._id),
      activeRunId(ws._id),
    ]);

    const engines = engineOptions().map((o) => ({ id: o.id, label: o.label, credits: o.credits, available: o.available === true }));
    const gpt = engines.find((o) => o.id === 'chatgpt');
    let moreCost = 10;
    try {
      moreCost = resolveCredits('clusteringRun', { tier, mode: 'more', checkEngines: [] });
    } catch { /* list price */ }
    return res.json({
      creditCost,
      aiCheckCost: gpt ? gpt.credits : aiCheckCost,
      aiCheckAvailable: gpt ? gpt.available : checkAvailable(),
      engines,
      moreCost,
      drillCost: creditCost,
      moreCount: { ...MORE_COUNT },
      maxPages: MAX_MORE_PAGES,
      maxPrompts: LIMITS.maxPrompts,
      brandDomain: brandDomain || null,
      activeRunId: active,
      trackedPrompts,
      recentSearches,
    });
  } catch (err) {
    console.error(`${LOG} getMeta error:`, err && err.message);
    return res.status(500).json({ error: 'We could not load this page. Try again.', code: 'INTERNAL' });
  }
}

// ─── GET / (runs list) ─────────────────────────────────────────────────────

async function listRuns(req, res) {
  try {
    const rows = await AiSearchClusterRun.find({ workspaceId: req.workspace._id })
      .select(LIST_FIELDS)
      .sort({ createdAt: -1 })
      .limit(LIMITS.listMax)
      .lean();
    const { summarizeRun } = derive();
    return res.json({ runs: rows.map((r) => summarizeRun(r)) });
  } catch (err) {
    console.error(`${LOG} listRuns error:`, err && err.message);
    return res.status(500).json({ error: 'We could not load your maps. Try again.', code: 'INTERNAL' });
  }
}

// ─── POST / (create + hold + start) ────────────────────────────────────────

/**
 * Hold the run's price. Returns { txId, amount } (txId null when nothing is
 * charged: deduction off for the tier, or a price of 0) or { status, body }
 * to answer with. Shapes copied from analysisController.reserveReScore.
 */
async function holdCredits(req, run) {
  const cc = req.creditContext || {};
  if (!cc.deductionEnabled) return { txId: null, amount: 0 };
  let amount = 0;
  try {
    // The same amount the route gate estimated (estClusteringRun).
    amount = resolveCredits('clusteringRun', {
      tier: cc.tier,
      mode: run.mode || 'new',
      checkEngines: Array.isArray(run.checkEngines) ? [...run.checkEngines] : [],
      aiCheck: run.aiCheck === true,
    });
  } catch (e) {
    console.error(`${LOG} price lookup failed (not charged):`, e && e.message);
    return { txId: null, amount: 0 };
  }
  if (!amount || amount <= 0) return { txId: null, amount: 0 };

  try {
    const { transactionId } = await creditService.preDeduct(cc.orgId, cc.userId || req.user?.userId, amount, 'clusteringRun', {
      feature: 'clusteringRun',
      workspaceId: req.workspace._id,
      runId: String(run._id),
    });
    return { txId: transactionId ? String(transactionId) : null, amount: transactionId ? amount : 0 };
  } catch (e) {
    if (creditService.isInsufficientCreditsError(e)) {
      let balance = 0;
      try {
        balance = (await creditService.getBalance(cc.orgId, cc.userId || req.user?.userId)).total || 0;
      } catch { /* the 402 still answers */ }
      const tier = cc.tier || '';
      // Same shape as the requireCredits gate's 402.
      return {
        status: 402,
        body: {
          error: `Insufficient credits. You have ${balance} but need ${amount}.`,
          code: 'INSUFFICIENT_CREDITS',
          balance,
          required: amount,
          tier,
          upgradeHint: tier !== 'agency' ? 'Upgrade your plan for more credits.' : null,
        },
      };
    }
    console.error(`${LOG} credit hold failed: ${creditService.describeReserveError(e)}`);
    return { status: 503, body: { code: 'CREDITS_BUSY', error: creditService.CREDITS_BUSY_MESSAGE } };
  }
}

async function createRun(req, res) {
  const ws = req.workspace;
  const mode = modeOf(req.body);
  if (!mode) return invalid(res, 'mode', 'Choose how to start the map.');
  let input;
  if (mode === 'new') {
    const parsed = readCreateBody(req.body);
    if (parsed.error) return invalid(res, parsed.field, parsed.error);
    input = { ...parsed.value, mode: 'new' };
  } else {
    let child;
    try {
      child = await readChildBody(req.body, ws, mode);
    } catch (e) {
      console.error(`${LOG} createRun parent read failed:`, e && e.message);
      return res.status(500).json({ error: 'We could not start the map. Try again.', code: 'INTERNAL' });
    }
    if (child.status) return res.status(child.status).json(child.body);
    input = child.value;
  }

  let run = null;
  // Outside the try, so the catch can refund a hold the link step never
  // stored on the run (review F3).
  let hold = null;
  try {
    const now = new Date();
    const doc = () => new AiSearchClusterRun({
      organizationId: ws.organizationId || null,
      workspaceId: ws._id,
      userId: req.user?.userId || null,
      topic: input.topic,
      countryCode: input.countryCode,
      countryName: input.countryName,
      languageName: input.languageName,
      brandDomain: input.brandDomain,
      userPrompts: input.prompts,
      aiCheck: input.aiCheck === true,
      checkEngines: input.checkEngines || [],
      mode: input.mode || 'new',
      parentRunId: input.parentRunId || null,
      parentClusterId: input.parentClusterId || null,
      keepClusterIds: input.keepClusterIds || [],
      moreCount: input.moreCount || null,
      tier: (req.creditContext && req.creditContext.tier) || '',
      status: 'queued',
      stage: 'queued',
      active: true,
      heartbeatAt: now,
      progress: { stage: 'queued', done: 0, total: 0 },
    });

    try {
      run = await doc().save();
    } catch (e) {
      if (!isDuplicateKey(e)) throw e;
      // One active run per workspace. A run left behind by a process that
      // died is failed (and refunded) here first, so it never blocks the next.
      // When nothing is active any more (swept, or it just ended), try once more.
      await runner.sweepStaleAiSearchClusterRuns({ workspaceId: ws._id }).catch(() => 0);
      let blocking = await activeRunId(ws._id);
      if (!blocking) {
        try {
          run = await doc().save();
        } catch (e2) {
          if (!isDuplicateKey(e2)) throw e2;
          blocking = await activeRunId(ws._id);
        }
      }
      if (!run) {
        return res.status(409).json({ error: RUN_IN_PROGRESS_ERROR, code: 'RUN_IN_PROGRESS', runId: blocking });
      }
    }

    hold = await holdCredits(req, run);
    if (hold.status) {
      await AiSearchClusterRun.deleteOne({ _id: run._id }).catch((e) => console.error(`${LOG} could not remove an unheld run:`, e && e.message));
      return res.status(hold.status).json(hold.body);
    }

    if (hold.txId) {
      // Only while still queued: a run the sweep took meanwhile gets its
      // hold back now, not at the credit orphan sweep (boot or 3 AM, and
      // only for holds older than 30 minutes).
      const linked = await AiSearchClusterRun.findOneAndUpdate(
        { _id: run._id, status: 'queued', active: true },
        { $set: { creditTxId: hold.txId, creditAmount: hold.amount } },
        { new: true },
      );
      if (!linked) {
        await runner.refundHold(hold.txId, `refund of an unlinked hold for run ${run._id}`);
        return res.status(503).json({ error: 'We could not start the map. Nothing was charged. Try again.', code: 'INTERNAL' });
      }
      run = linked;
    }

    recordObservation('ai_search_clusters_run_started', {
      workspaceNumber: ws.workspaceNumber,
      country: input.countryCode,
      prompts: input.prompts.length,
      brandDomain: !!input.brandDomain,
      aiCheck: input.aiCheck === true,
      mode: input.mode || 'new',
      engines: (input.checkEngines || []).length,
    }, req.user?.userId, req.user?.impersonatedBy);

    const view = run.toObject({ depopulate: true });
    for (const f of ['runToken', 'creditTxId', 'creditAmount', 'tier', '__v', 'pool']) delete view[f];
    res.status(202).json({ run: derive().deriveRunView(view, { parent: null, children: [] }) });
    runner.startRun(String(run._id));
    return undefined;
  } catch (err) {
    console.error(`${LOG} createRun error:`, err && err.message);
    if (run && run._id && !res.headersSent) {
      // Never leave an active run without a runner: it would block the
      // workspace until the stale sweep. A hold, if any, is refunded: the
      // one stored on the run, or the one just taken when the link step
      // itself failed (review F3). refund() claims a pending hold once, so
      // the same id twice refunds once.
      const left = await AiSearchClusterRun.findOneAndDelete({ _id: run._id, status: 'queued' }).lean().catch(() => null);
      const txId = (left && left.creditTxId) || (hold && hold.txId) || null;
      if (txId) await runner.refundHold(txId, `refund of an unstarted run ${run._id}`);
    }
    if (res.headersSent) return undefined;
    return res.status(500).json({ error: 'We could not start the map. Try again.', code: 'INTERNAL' });
  }
}

// ─── GET /:runId ───────────────────────────────────────────────────────────

/** The breadcrumb parent of a more / drill run (types.ts RunParent), null when gone. Never throws. */
async function parentView(run) {
  if (!run.parentRunId) return null;
  try {
    const p = await AiSearchClusterRun.findOne({ _id: run.parentRunId, workspaceId: run.workspaceId })
      .select('topic clusters.id clusters.name')
      .lean();
    if (!p) return null;
    const page = run.parentClusterId ? (p.clusters || []).find((c) => c.id === run.parentClusterId) : null;
    return {
      runId: String(p._id),
      topic: p.topic,
      clusterId: page ? page.id : null,
      clusterName: page ? page.name : null,
    };
  } catch (e) {
    console.warn(`${LOG} parent lookup failed:`, e && e.message);
    return null;
  }
}

/**
 * Runs started from this one, newest first, max 20 (per earlier map too), and
 * the finished drill-downs of its kept topics. [] on error.
 */
async function childrenOf(run) {
  try {
    const query = await runMap.childrenQuery(run);
    const rows = await AiSearchClusterRun.find(query)
      .sort({ createdAt: -1 })
      .limit(20 * query.$or.length)
      .select('mode status topic parentClusterId createdAt')
      .lean();
    return rows.map((r) => ({
      runId: String(r._id),
      mode: r.mode || 'new',
      status: r.status,
      topic: r.topic,
      parentClusterId: r.parentClusterId || null,
      createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : null,
    }));
  } catch (e) {
    console.warn(`${LOG} children lookup failed:`, e && e.message);
    return [];
  }
}

async function getRun(req, res) {
  try {
    const run = await AiSearchClusterRun.findOne({ _id: req.params.runId, workspaceId: req.workspace._id })
      .select(VIEW_FIELDS)
      .lean();
    if (!run) return res.status(404).json({ ...NOT_FOUND_BODY });
    const [parent, children] = await Promise.all([parentView(run), childrenOf(run)]);
    return res.json({ run: derive().deriveRunView(run, { parent, children }) });
  } catch (err) {
    console.error(`${LOG} getRun error:`, err && err.message);
    return res.status(500).json({ error: 'We could not load this map. Try again.', code: 'INTERNAL' });
  }
}

// ─── GET /:runId/map ───────────────────────────────────────────────────────

/**
 * What the workspace already has for each keyword of the run, and its
 * finished drill-downs (services/aiSearchClusters/map.js). Free and read only.
 * Same gates and same 404 as getRun.
 */
async function getRunMap(req, res) {
  try {
    const run = await AiSearchClusterRun.findOne({ _id: req.params.runId, workspaceId: req.workspace._id })
      .select(VIEW_FIELDS)
      .lean();
    if (!run) return res.status(404).json({ ...NOT_FOUND_BODY });
    return res.json(await runMap.buildRunMap({
      run, workspace: req.workspace, role: req.workspaceRole, fields: VIEW_FIELDS,
    }));
  } catch (err) {
    console.error(`${LOG} getRunMap error:`, err && err.message);
    return res.status(500).json({ error: 'We could not load this map. Try again.', code: 'INTERNAL' });
  }
}

// ─── DELETE /:runId ────────────────────────────────────────────────────────

async function deleteRun(req, res) {
  try {
    const scope = { _id: req.params.runId, workspaceId: req.workspace._id };
    const run = await AiSearchClusterRun.findOne(scope).select('_id active').lean();
    if (!run) return res.status(404).json({ ...NOT_FOUND_BODY });
    if (run.active) {
      return res.status(409).json({ error: 'This map is still being built. You can delete it when it is done.', code: 'RUN_ACTIVE' });
    }
    // active never goes back to true, so this cannot remove a live run.
    const { deletedCount } = await AiSearchClusterRun.deleteOne({ ...scope, active: false });
    if (!deletedCount) return res.status(404).json({ ...NOT_FOUND_BODY });
    return res.json({ ok: true });
  } catch (err) {
    console.error(`${LOG} deleteRun error:`, err && err.message);
    return res.status(500).json({ error: 'We could not delete this map. Try again.', code: 'INTERNAL' });
  }
}

module.exports = {
  getMeta,
  listRuns,
  createRun,
  getRun,
  getRunMap,
  deleteRun,
  LIMITS,
  MORE_COUNT,
  MAX_MORE_PAGES,
  __test: { readCreateBody, readCheckEngines, readChildBody, resolveMarket },
};
