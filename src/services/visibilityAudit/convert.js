'use strict';

/**
 * AI Audits: a lead becomes a client (aud/SPEC.md section 1, step 6).
 *
 * Makes the client's workspace and an AI Tracker monitor with the questions,
 * rivals and engines of the audit, so the first scan can be compared with the
 * report the client saw (leadView.baselineFor).
 *
 * One conversion per lead: everything runs inside a lock of the lead, the new
 * workspace is saved on the lead before the tracker is touched, and a second
 * click answers the same workspace. A tracker that could not be made is a
 * warning, never an error: the workspace exists, and a second click tries
 * only the missing tracker.
 *
 * Lock order: audit-convert:<lead>, then workspace-create, then
 * tracker-prompts. Nothing else takes audit-convert.
 */

const AiTracker = require('../../models/AiTracker');
const UsageTracker = require('../../models/UsageTracker');
const UserUsageTracker = require('../../models/UserUsageTracker');
const VisibilityAudit = require('../../models/VisibilityAudit');
const VisibilityAuditLead = require('../../models/VisibilityAuditLead');
const Workspace = require('../../models/Workspace');
const { googleCountryOf } = require('../../config/aiTrackerEngines');
const { cleanName, nameKey, LIMITS } = require('../aiTrackerBrandProfile');
const { getAvailablePlatformIdsSilent } = require('../aiTrackerScanEngine');
const auditService = require('../auditService');
const freeBundle = require('../freeBundle');
const orgLock = require('../orgLock');
const tierService = require('../tierService');
const promptCapacity = require('../trackerPromptCapacity');
const workspaceCreateService = require('../workspaceCreateService');
const config = require('./config');
const events = require('./events');
const leads = require('./leads');
const { hiddenKey } = require('./publicView');
const { refusal, invalid, isPlainObject, readLine } = require('./agencyInput');

const NAME_MAX = 50; // a workspace name
const PROMPT_MAX = 240;
/** The most questions one conversion adds, also on a plan without a limit. */
const PROMPTS_MAX = 100;
const LOCK = { ttlMs: 60 * 1000, waitMs: 15 * 1000 };
const LOG = '[visibility-audit]';

const plural = (n, one) => `${n} ${n === 1 ? one : `${one}s`}`;
const textKey = (s) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const labelOf = (id) => config.ENGINES.find((e) => e.id === id).label;
const listOf = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

/** The first of each, compared by `keyOf`. */
function unique(items, keyOf) {
  const seen = new Set();
  return items.filter((item) => {
    const key = keyOf(item);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ─── What the audit gives ───────────────────────────────────────────────────

const reportOf = (orgId, leadId) => VisibilityAudit.findOne({ leadId, organizationId: orgId, status: 'done' })
  .sort({ createdAt: -1 }).select('questions engines edits.hiddenRivals result.business result.rivalsAll').lean();

/** The names the business goes by, for the tracker's brand matching. */
function aliasesOf(lead, audit) {
  const business = (audit.result && audit.result.business) || {};
  return unique([lead.businessName, business.name].map(cleanName), nameKey)
    .filter((name) => name.length <= LIMITS.nameLength && name.toLowerCase() !== lead.host)
    .slice(0, LIMITS.brandAliases);
}

/** Rivals the agency left on the report. Directories are no competitors. */
function rivalsOf(lead, audit) {
  const hidden = new Set(((audit.edits && audit.edits.hiddenRivals) || []).map(hiddenKey));
  const own = new Set(aliasesOf(lead, audit).map(nameKey));
  const names = ((audit.result && audit.result.rivalsAll) || [])
    .filter((r) => r.listed !== false && !hidden.has(hiddenKey(r.name)) && !config.isDirectoryName(r.name))
    .map((r) => cleanName(r.name));
  return unique(names, nameKey).filter((n) => n.length <= LIMITS.nameLength && !own.has(nameKey(n))).slice(0, LIMITS.competitors);
}

/** Engines of the audit that the tracker can ask on this server, in our order. */
function enginesOf(audit) {
  const canTrack = new Set(getAvailablePlatformIdsSilent());
  return config.ENGINE_IDS.filter((id) => (audit.engines || []).includes(id) && canTrack.has(id));
}

/**
 * How much of a tracker the plan has left for a new workspace. The same four
 * limits createMonitor checks: per monitor, tracked at the same time, added
 * per month (Free: ever), and monitors at all.
 */
async function trackerRoom(orgId, { userId, req }) {
  const info = await tierService.getOrgTierConfig(orgId);
  const plan = info.tier === 'free' ? await freeBundle.applyToFreeConfig(info.config, { req }) : info.config;
  const pool = await promptCapacity.capacity(orgId, { tierInfo: { tier: info.tier, config: plan } });
  const room = [PROMPTS_MAX];
  if (plan?.maxAiTrackerMonitors === 0) room.push(0);
  if (pool.perMonitorCap != null) room.push(pool.perMonitorCap);
  if (pool.limitUnits != null) room.push(pool.limitUnits - pool.usedUnits);
  if (plan?.maxAiTrackerPromptsPerMonth != null) {
    const type = plan.aiTrackerPromptLimitType || 'monthly';
    const used = type === 'lifetime'
      ? await UserUsageTracker.getCount(userId, 'aiTrackerPromptsCreated')
      : await UsageTracker.getCount(orgId, 'aiTrackerPromptsCreated', tierService.getPeriod(type));
    room.push(plan.maxAiTrackerPromptsPerMonth - used);
  }
  return {
    maxPrompts: Math.max(0, Math.min(...room)),
    maxEngines: Math.max(0, plan?.maxAiTrackerPlatforms ?? config.ENGINE_IDS.length),
  };
}

/** The client's workspace, while it still belongs to this organization. */
const clientWorkspace = (orgId, lead) => (lead.convertedWorkspaceId
  ? Workspace.findOne({ _id: lead.convertedWorkspaceId, organizationId: orgId }).select('workspaceNumber name organizationId userId locked').lean()
  : null);

/** The report a conversion starts from. Throws when there is none to use. */
async function usableReport(orgId, lead) {
  if (lead.doNotContact) throw refusal(409, 'DO_NOT_CONTACT', 'This business asked not to be contacted.');
  const audit = await reportOf(orgId, lead._id);
  if (!audit) throw refusal(409, 'NOT_READY', 'Run the audit first. The new workspace starts from its questions.');
  return audit;
}

// ─── Preview ────────────────────────────────────────────────────────────────

/** GET leads/:id/convert: what one click would make, and what the plan allows. */
async function preview({ org, leadId, userId, req }) {
  const lead = await leads.findLead(org._id, leadId);
  const audit = await usableReport(org._id, lead);
  const [room, existing] = await Promise.all([trackerRoom(org._id, { userId, req }), clientWorkspace(org._id, lead)]);
  const full = existing ? null : await workspaceCreateService.workspaceQuota(org._id);
  const engines = enginesOf(audit);
  const business = (audit.result && audit.result.business) || {};
  return {
    suggestedName: (cleanName(lead.businessName || business.name) || lead.host).slice(0, NAME_MAX).trim(),
    prompts: unique((audit.questions || []).map((q) => q.text), textKey),
    competitors: rivalsOf(lead, audit),
    engines: engines.map((id) => ({ id, label: labelOf(id) })),
    maxPrompts: room.maxPrompts,
    // Without an engine that can be asked there is no tracker to offer.
    maxEngines: engines.length ? room.maxEngines : 0,
    blocked: full ? {
      code: 'QUOTA_EXCEEDED',
      message: workspaceCreateService.quotaMessage(full),
      addOn: full.addOn && full.addOn.remaining > 0 ? { price: full.addOn.price } : null,
    } : null,
  };
}

// ─── Convert ────────────────────────────────────────────────────────────────

function readList(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 200 || value.some((v) => typeof v !== 'string')) throw invalid(field, 'Send a list of texts.');
  return value;
}

function readBody(body) {
  if (!isPlainObject(body)) throw refusal(400, 'VALIDATION', 'Send the name of the workspace.');
  const name = readLine(body.workspaceName, NAME_MAX, 'workspaceName');
  if (!name) throw invalid('workspaceName', 'Enter a name for the workspace.');
  return {
    name,
    prompts: unique(readList(body.prompts, 'prompts').map((p) => readLine(p, PROMPT_MAX, 'prompts')).filter(Boolean), textKey),
    competitors: unique(readList(body.competitors, 'competitors').map(cleanName), nameKey),
    engines: config.ENGINE_IDS.filter((id) => readList(body.engines, 'engines').includes(id)),
  };
}

/** Run an Express handler and answer what it sent: { status, body }. */
async function callHandler(handler, req, fields) {
  const out = { status: 200, body: null };
  const res = {
    status(code) { out.status = code; return res; },
    json(body) { out.body = body; return res; },
  };
  // Everything of the real request (the session, ip, headers) but our body.
  await handler(Object.assign(Object.create(req), fields), res);
  return out;
}

/**
 * The monitor, through the same code as "Add monitor", trimmed to what the
 * plan allows. Answers the warnings for the person; never throws.
 */
async function addMonitor({ org, lead, audit, workspace, wanted, userId, req }) {
  const warnings = [];
  const missing = (why) => `The AI Tracker was not set up. ${why} You can add it in the new workspace.`;
  try {
    if (!wanted.prompts.length) return [missing('No questions were chosen.')];
    const room = await trackerRoom(org._id, { userId, req });
    if (room.maxPrompts === 0 || room.maxEngines === 0) return [missing('Your plan has no room for more tracked questions.')];
    const canAsk = enginesOf(audit);
    const chosen = wanted.engines.filter((id) => canAsk.includes(id));
    if (!chosen.length) return [missing('None of the chosen AI engines can be tracked now.')];

    const engines = chosen.slice(0, room.maxEngines);
    if (engines.length < chosen.length) {
      warnings.push(`Your plan tracks ${plural(room.maxEngines, 'AI engine')} in a monitor. We added ${listOf(engines.map(labelOf))}.`);
    }
    const prompts = wanted.prompts.slice(0, room.maxPrompts);
    if (prompts.length < wanted.prompts.length) {
      warnings.push(`Your plan has room for ${plural(room.maxPrompts, 'more question')}. We added the first ${prompts.length} of ${wanted.prompts.length}.`);
    }
    const short = wanted.competitors.filter((n) => n.length <= LIMITS.nameLength);
    const competitors = short.slice(0, LIMITS.competitors);
    if (competitors.length < wanted.competitors.length) {
      warnings.push(`We added ${plural(competitors.length, 'competitor')} of ${wanted.competitors.length}. A tracker takes ${LIMITS.competitors}, with names up to ${LIMITS.nameLength} characters.`);
    }

    // Loaded here: the tracker controller is large, and only this step needs it.
    const tracker = require('../../controllers/aiTrackerController');
    const country = googleCountryOf(lead.countryCode);
    const made = await callHandler((...args) => tracker.createMonitor(...args), req, {
      workspace,
      params: { workspaceNumber: String(workspace.workspaceNumber) },
      body: {
        domain: lead.host,
        name: wanted.name,
        prompts,
        platforms: engines,
        brandAliases: aliasesOf(lead, audit),
        competitors,
        ...(country ? { googleCountry: country } : {}),
      },
    });
    if (made.status < 400) return warnings;
    console.error(`${LOG} no tracker for a converted lead: ${made.status}`, (made.body && made.body.code) || '');
    return [missing(made.status < 500 && made.body && made.body.error ? String(made.body.error) : 'Something went wrong on our side.')];
  } catch (err) {
    console.error(`${LOG} no tracker for a converted lead:`, err.name, err.code || '');
    return [missing('Something went wrong on our side.')];
  }
}

/** Save the workspace on the lead. When that fails the empty workspace goes, so a retry starts clean. */
async function linkWorkspace({ org, lead, workspace, userId }) {
  try {
    const r = await VisibilityAuditLead.updateOne(
      leads.mine(org._id, { _id: lead._id }),
      { $set: { convertedWorkspaceId: workspace._id, convertedAt: new Date(), convertedBy: userId, status: 'won' } },
    );
    if (r.matchedCount === 1) return;
  } catch (err) {
    console.error(`${LOG} could not save a conversion:`, err.name, err.code || '');
  }
  await Workspace.deleteOne({ _id: workspace._id, organizationId: org._id });
  throw refusal(503, 'TRY_AGAIN', 'The workspace could not be created. Please try again in a moment.', { retryAfter: 5 });
}

/**
 * POST leads/:id/convert.
 * @returns {Promise<{ created: boolean, body: { workspaceNumber, workspaceName, warnings } }>}
 */
async function convert({ org, leadId, userId, body, req }) {
  const wanted = readBody(body);
  await leads.findLead(org._id, leadId);
  if ((org.lifecycleStatus || 'active') !== 'active') {
    throw refusal(409, 'ORG_INACTIVE', 'This organization is being closed, so it cannot get a new workspace.');
  }
  return orgLock.withLock(`audit-convert:${leadId}`, async () => {
    const lead = await leads.findLead(org._id, leadId); // again: a first click may have finished
    const done = (workspace, created, warnings) => ({
      created, body: { workspaceNumber: workspace.workspaceNumber, workspaceName: workspace.name, warnings },
    });

    const existing = await clientWorkspace(org._id, lead);
    if (existing) {
      const audit = await reportOf(org._id, lead._id);
      const complete = !audit || existing.locked === true || await AiTracker.exists({ workspaceId: existing._id });
      return done(existing, false, complete ? [] : await addMonitor({ org, lead, audit, workspace: existing, wanted, userId, req }));
    }

    const audit = await usableReport(org._id, lead);
    const made = await workspaceCreateService.createWorkspaceForOrg({
      orgId: org._id, creatorId: userId, name: wanted.name, onNameClash: 'suffix',
    });
    if (made.quota) {
      throw refusal(429, 'QUOTA_EXCEEDED', workspaceCreateService.quotaMessage(made), {
        quota: made.quota, ...(made.addOn ? { addOn: made.addOn } : {}),
      });
    }
    const { workspace } = made;
    await linkWorkspace({ org, lead, workspace, userId });
    auditService.record({
      organizationId: org._id,
      workspaceId: workspace._id,
      userId,
      actorEmail: req.user.email,
      impersonatedBy: req.user.impersonatedBy || null,
      action: 'workspace.create',
      resourceId: workspace._id,
      meta: { name: workspace.name, source: 'ai_audit' },
      ip: req.ip,
    });
    const warnings = await addMonitor({ org, lead, audit, workspace, wanted, userId, req });
    events.onConverted(lead, workspace);
    return done(workspace, true, warnings);
  }, LOCK);
}

module.exports = { preview, convert, trackerRoom };
