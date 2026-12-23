'use strict';

/**
 * AI Audits: what the agency sees of a lead (LeadRow and LeadDetail in
 * types.ts), the short message it can send, and "then and now" after the lead
 * became a client.
 *
 * Whitelists: a view is built field by field, so a token, a hash or a raw
 * answer never leaves the server by accident. Every read is inside the
 * organization of the lead.
 */

const AiTracker = require('../../models/AiTracker');
const AiTrackerScan = require('../../models/AiTrackerScan');
const VisibilityAudit = require('../../models/VisibilityAudit');
const VisibilityAuditPage = require('../../models/VisibilityAuditPage');
const Workspace = require('../../models/Workspace');
const reportEmailService = require('../reportEmailService');
const { normalizeDomainInput } = require('../aiTrackerBrandProfile');
const { patchCarriedAnswers } = require('../aiTrackerCarry');
const { isMeasured } = require('../aiTrackerVisibility');
const { planCells } = require('./ask');
const brand = require('./brand');
const { HOT_VIEWS, HOT_WINDOW_MS } = require('./events');
const { factsOf } = require('./facts');
const names = require('./names');
const { hiddenKey } = require('./publicView');
const { marketOf } = require('./questions');
const { professionalsIn } = require('./result');
const { toPlainText } = require('./text');

const ACTIVE = ['queued', 'running'];
/** Earlier audits listed on a lead. */
const AUDITS_SHOWN = 20;
/** An audit as the drawer needs it: never the raw answers or the site check. */
const AUDIT_FIELDS = [
  'leadId', 'status', 'error', 'createdAt', 'startedAt', 'finishedAt', 'revokedAt', 'revokedBy', 'reportTokenEnc', 'edits', 'questions', 'engines', 'progress', 'input', 'funding.state',
  'result.business', 'result.checkedAt', 'result.headline', 'result.score', 'result.summary', 'result.rivals', 'result.rivalsAll', 'result.engines',
  'result.readiness.passed', 'result.readiness.counted', 'result.openQuestions', 'result.businessesNamed', 'result.fixes.id',
].join(' ');

const orNull = (v) => (v === undefined || v === '' ? null : v);
const iso = (d) => (d ? new Date(d).toISOString() : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// ─── Rows ───────────────────────────────────────────────────────────────────

/**
 * Booking clicked, or the report opened twice or more in 7 days (the same
 * numbers as the notification in events.js). Never for a client, and never
 * for a business that asked for no contact: "hot" means "call them now".
 */
function isHot(lead, now = Date.now()) {
  if (lead.doNotContact || lead.convertedWorkspaceId) return false;
  if (lead.bookingClickedAt) return true;
  const since = now - HOT_WINDOW_MS;
  return (lead.events || []).filter((e) => e.type === 'report_viewed' && new Date(e.at).getTime() > since).length >= HOT_VIEWS;
}

/** The same rule as isHot, for a query. */
function hotFilter(now = Date.now()) {
  const since = new Date(now - HOT_WINDOW_MS);
  const visits = {
    $size: {
      $filter: {
        input: { $ifNull: ['$events', []] },
        cond: { $and: [{ $eq: ['$$this.type', 'report_viewed'] }, { $gt: ['$$this.at', since] }] },
      },
    },
  };
  return {
    doNotContact: { $ne: true },
    convertedWorkspaceId: null,
    $or: [
      { bookingClickedAt: { $ne: null } },
      { lastViewedAt: { $gt: since }, $expr: { $gte: [visits, HOT_VIEWS] } },
    ],
  };
}

function progressOf(audit) {
  const p = audit.progress || {};
  const total = num(p.total) ?? planCells({ questions: audit.questions, engines: audit.engines }).length;
  return { done: Math.min(num(p.done) ?? 0, total), total };
}

/** `active`: the audit row while it waits or runs, for the progress. */
function toAudit(lead, active) {
  const latest = lead.latest || {};
  if (!lead.latestAuditId || !latest.state) return null;
  const running = ACTIVE.includes(latest.state);
  return {
    id: String(lead.latestAuditId),
    // A list that is a moment behind the audit shows the audit.
    state: running && active && ACTIVE.includes(active.status) ? active.status : latest.state,
    ...(running && active ? progressOf(active) : { done: 0, total: 0 }),
    score: num(latest.score),
    named: num(latest.named),
    measured: num(latest.measured),
    topRival: orNull(latest.topRival),
    topRivalNamed: num(latest.topRivalNamed),
    finishedAt: iso(latest.finishedAt),
  };
}

function toRow(lead, { active = null, workspace = null, now }) {
  return {
    id: String(lead._id),
    source: lead.source,
    host: lead.host,
    businessName: orNull(lead.businessName),
    service: lead.service,
    area: orNull(lead.area),
    countryCode: lead.countryCode,
    email: orNull(lead.email),
    contactName: orNull(lead.contactName),
    phone: orNull(lead.phone),
    status: lead.status,
    waiting: lead.waiting === true,
    waitingReason: lead.waiting === true ? orNull(lead.waitingReason) : null,
    audit: toAudit(lead, active),
    reportViews: lead.reportViews || 0,
    lastViewedAt: iso(lead.lastViewedAt),
    bookingClickedAt: iso(lead.bookingClickedAt),
    hot: isHot(lead, now),
    doNotContact: lead.doNotContact === true,
    converted: workspace ? { workspaceNumber: workspace.workspaceNumber, workspaceName: workspace.name } : null,
    createdAt: iso(lead.createdAt),
  };
}

const byId = (rows) => new Map(rows.map((r) => [String(r._id), r]));

/** LeadRow[] in the order given, with two reads for the whole list. */
async function toRows(orgId, leads, { now = Date.now() } = {}) {
  const running = leads.filter((l) => l.latestAuditId && l.latest && ACTIVE.includes(l.latest.state)).map((l) => l.latestAuditId);
  const converted = leads.map((l) => l.convertedWorkspaceId).filter(Boolean);
  const [audits, workspaces] = await Promise.all([
    running.length
      ? VisibilityAudit.find({ _id: { $in: running }, organizationId: orgId }).select('status progress questions engines').lean()
      : [],
    // A client that moved to another organization is not shown as ours.
    converted.length
      ? Workspace.find({ _id: { $in: converted }, organizationId: orgId }).select('workspaceNumber name').lean()
      : [],
  ]);
  const [auditOf, workspaceOf] = [byId(audits), byId(workspaces)];
  return leads.map((lead) => toRow(lead, {
    active: auditOf.get(String(lead.latestAuditId)) || null,
    workspace: workspaceOf.get(String(lead.convertedWorkspaceId)) || null,
    now,
  }));
}

// ─── The message to send ────────────────────────────────────────────────────

const WORDS_MAX = 79;
const ENGINE_NAMES = { chatgpt: 'ChatGPT', gemini: 'Gemini', ai_overview: 'Google', perplexity: 'Perplexity', claude: 'Claude' };

const wordCount = (text) => text.split(/\s+/).filter(Boolean).length;

/** "A", "A and B", "A, B and C" */
function listOf(items) {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Questions where the report shows others and not this business. */
function missingQuestions(audit) {
  const hidden = new Set(((audit.edits && audit.edits.hiddenRivals) || []).map(hiddenKey));
  return (audit.result.openQuestions || []).filter((q) => (q.rivals || []).some((name) => !hidden.has(hiddenKey(name)))).length;
}

/** What the answers say about this business. Only counts that are in the report. */
function finding({ audit, facts, name, withRival }) {
  const answers = plural(facts.measured, 'answer');
  if (facts.named === 0) {
    if (audit.result.businessesNamed === 0) return `None of the ${answers} named a business.`;
    const rival = withRival && facts.topRival && facts.topRivalNamed ? ` ${facts.topRival} was named in ${facts.topRivalNamed}.` : '';
    return `None of the ${answers} named ${name}.${rival}`;
  }
  const missing = missingQuestions(audit);
  const total = (audit.questions || []).length;
  const gap = missing > 0 ? ` For ${missing} of the ${total} questions, AI named others and not you.` : '';
  return `${name} was named in ${facts.named} of ${answers}.${gap}`;
}

/**
 * A short opener for the agency's own email: what we asked, what came back,
 * the link. True for this report and nothing more: no promise, no judgement
 * (aud/SPEC.md D17). Always under 80 words, so long names take the short form.
 * Null when there is no report that opens, or no contact is wanted.
 */
function outreachFor({ lead, audit, agencyName, url }) {
  if (!url || !audit || audit.status !== 'done' || !audit.result || audit.revokedAt || lead.doNotContact) return null;
  const facts = factsOf(audit);
  if (facts.named == null || !facts.measured) return null;
  const { result } = audit;
  const name = lead.businessName || (result.business && result.business.name) || lead.host;
  const what = lead.area ? `${lead.service} in ${lead.area}` : lead.service;
  const engines = (result.engines || []).filter((e) => e.measured > 0).map((e) => ENGINE_NAMES[e.id] || e.label);
  const day = new Date(result.checkedAt || audit.finishedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
  const first = String(lead.contactName || '').trim().split(/\s+/)[0];
  const total = (audit.questions || []).length;
  // Claude gets fewer questions than the others, and the report says so.
  const all = (result.engines || []).every((e) => !e.measured || e.asked >= total);
  const questions = `${all ? '' : 'up to '}${plural(total, 'question')}`;
  const about = { long: ` about "${what}"`, short: ' that a buyer would ask' };
  const intro = lead.source === 'form' ? `Thank you for checking ${lead.host} with us. ` : '';

  const compose = ({ business, withRival, topic }) => [
    first ? `Hi ${first},` : 'Hi,',
    `${intro}On ${day} I checked ${questions}${about[topic]} in ${listOf(engines)}.`,
    finding({ audit, facts, name: business, withRival }),
    `The full answers${(result.fixes || []).length ? ' and what I would fix first' : ''} are here:\n${url}`,
    'Do you want to go through it together?',
    agencyName,
  ].join('\n\n');

  const forms = [
    { business: name, withRival: true, topic: 'long' },
    { business: name, withRival: false, topic: 'long' },
    { business: lead.host, withRival: false, topic: 'long' },
    { business: lead.host, withRival: false, topic: 'short' },
  ].map(compose);
  return {
    subject: `What AI answers for "${what}"`,
    body: forms.find((text) => wordCount(text) <= WORDS_MAX) || forms[forms.length - 1],
  };
}

/** Whose name stands under the message: the name on the report. */
async function agencyNameFor(org) {
  let shown = null;
  try {
    shown = await brand.publicBrandFor(org._id);
  } catch {
    // Logged by brand.js. The lead still opens, signed with the organization's name.
  }
  if (shown && shown.isCustom) return shown.name;
  const page = await VisibilityAuditPage.findOne({ organizationId: org._id }).select('legalName').lean();
  return (page && page.legalName) || org.name;
}

// ─── Then and now ───────────────────────────────────────────────────────────

const promptKey = (text) => String(text || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** Who the business is, as the audit knew it (result.js reads names with the same facts). */
async function identityOf(lead, auditId) {
  const { input = {}, brand: found, site } = await VisibilityAudit.findById(auditId).select('input brand site.identity').lean() || {};
  const id = names.buildIdentity({
    host: input.host || lead.host,
    businessName: input.businessName || lead.businessName,
    brand: found,
    site,
    service: input.service,
    area: input.area,
    countryName: marketOf(input.countryCode || lead.countryCode).countryName,
  });
  return { ...id, service: String(input.service || '') };
}

/**
 * Does a stored scan answer name the business? Read with the audit's own name
 * rules, never with the tracker's `mentioned`: for the tracker "Austin Dental
 * Care" is "Austin Dental", so the same answer would count now and not then.
 * Null when the answer's text is not stored.
 */
function namedIn(p, id) {
  const { text, links } = toPlainText(p.aiResponse);
  if (!text) return null;
  const ranked = (p.brandRanking || []).filter((b) => b.brandName);
  const dropped = (p.excludedBrands || []).map((b) => b.name).filter(Boolean);
  const all = [...ranked.map((b) => b.brandName), ...dropped];
  // The tracker may write the client's name for a longer one, so that entry
  // proves nothing. The text does.
  const listed = [...ranked.filter((b) => !(b.isTargetBrand && names.isOwnName(b.brandName, id))).map((b) => b.brandName), ...dropped];
  const cited = (p.citedUrls || []).some((url) => names.sameSite(url, id.host));
  const people = professionalsIn(text, all, { service: id.service, lex: id.lex });
  return names.findOwn(names.indexText(text), id, { listed: [...listed, ...people], links, cited }).named;
}

/**
 * The client's newest full scan, counted the way the audit counts: answers
 * that name the business out of the answers that came back, for the questions
 * and engines of the audit only. Null when no scan of those exists yet, and
 * when the workspace belongs to another organization now: its scans are not
 * this agency's any more.
 */
async function latestScanOf(orgId, lead, audit) {
  if (!(await Workspace.exists({ _id: lead.convertedWorkspaceId, organizationId: orgId }))) return null;
  const trackers = await AiTracker.find({ workspaceId: lead.convertedWorkspaceId }).select('domain').lean();
  const own = trackers.filter((t) => normalizeDomainInput(t.domain) === lead.host).map((t) => t._id);
  if (!own.length) return null;
  const scan = await AiTrackerScan.findOne({
    trackerId: { $in: own }, status: 'ready', completedAt: { $ne: null },
    // A refresh of one prompt is not a measurement of the client.
    trigger: { $ne: 'single' },
  }).sort({ completedAt: -1 }).select('completedAt results.promptId results.prompt').lean();
  if (!scan) return null;
  const asked = new Set((audit.questions || []).map((q) => promptKey(q.text)));
  const promptIds = (scan.results || []).filter((r) => asked.has(promptKey(r.prompt))).map((r) => r.promptId);
  if (!promptIds.length) return null;

  // The answers are long, so only those of the audit's questions are read.
  const results = await AiTrackerScan.aggregate([
    { $match: { _id: scan._id } },
    { $unwind: '$results' },
    { $match: { 'results.promptId': { $in: promptIds } } },
    { $replaceRoot: { newRoot: '$results' } },
  ]);
  // An engine that was not due this time: its text is in the scan that asked it.
  await patchCarriedAnswers([{ results }]);
  const engines = new Set(audit.engines || []);
  const id = await identityOf(lead, audit._id);
  const read = results.flatMap((r) => r.platforms || []).filter((p) => engines.has(p.platformId) && isMeasured(p))
    .map((p) => namedIn(p, id)).filter((named) => named !== null);
  if (!read.length) return null;
  return { named: read.filter(Boolean).length, measured: read.length, at: iso(scan.completedAt) };
}

/** `audits`: newest first. The "before" is the last report made before the conversion. */
async function baselineFor(orgId, lead, audits) {
  if (!lead.convertedWorkspaceId || !lead.convertedAt) return null;
  const done = audits.filter((a) => a.status === 'done');
  const before = done.find((a) => new Date(a.finishedAt).getTime() <= new Date(lead.convertedAt).getTime()) || done[done.length - 1];
  const facts = factsOf(before);
  if (facts.named == null || facts.measured == null) return null;
  return {
    then: { named: facts.named, measured: facts.measured, at: iso(before.result.checkedAt || before.finishedAt) },
    now: await latestScanOf(orgId, lead, before),
  };
}

// ─── Detail ─────────────────────────────────────────────────────────────────

/** The full address of a finished report, also while its link is off. */
async function reportUrlOf(orgId, audit) {
  const token = audit.status === 'done' ? reportEmailService.openSecret(audit.reportTokenEnc) : null;
  return token ? (await brand.linksFor(orgId)).report(token) : null;
}

/** Was something taken for this audit? Not for one without a score: that is given back. */
function isCharged(audit) {
  const state = audit.funding && audit.funding.state;
  // "reserved" is the moment before it is settled or given back.
  return state === 'settled' || (state === 'reserved' && factsOf(audit).score != null);
}

function toReport(audit, { url, failedReason }) {
  const result = audit.result || {};
  const edits = audit.edits || {};
  const readiness = result.readiness || {};
  return {
    auditId: String(audit._id),
    checkedAt: iso(result.checkedAt || audit.finishedAt),
    url,
    revoked: Boolean(audit.revokedAt),
    revokedBy: audit.revokedBy || null,
    note: orNull(edits.note),
    videoUrl: orNull(edits.videoUrl),
    hiddenRivals: [...(edits.hiddenRivals || [])],
    rivals: (result.rivalsAll || []).map((r) => ({ name: r.name, named: r.named || 0, percent: r.percent || 0 })),
    questions: (audit.questions || []).map((q) => q.text),
    readinessPassed: readiness.passed || 0,
    readinessCounted: readiness.counted || 0,
    topFix: factsOf(audit).topFix,
    failedReason,
    charged: isCharged(audit),
  };
}

/** LeadDetail (types.ts) of one lead of `org`. */
async function toDetail(org, lead, { now = Date.now() } = {}) {
  const [[row], audits] = await Promise.all([
    toRows(org._id, [lead], { now }),
    VisibilityAudit.find({ leadId: lead._id, organizationId: org._id })
      .sort({ createdAt: -1 }).limit(AUDITS_SHOWN).select(AUDIT_FIELDS).lean(),
  ]);
  const newest = audits[0] || null;
  // While a new check runs or after it failed, the last report stays in use.
  const shown = audits.find((a) => a.status === 'done') || (newest && newest.status === 'failed' ? newest : null);
  const url = shown ? await reportUrlOf(org._id, shown) : null;
  const canWrite = Boolean(url) && !shown.revokedAt && !lead.doNotContact;
  const [agencyName, baseline] = await Promise.all([
    canWrite ? agencyNameFor(org) : null,
    baselineFor(org._id, lead, audits),
  ]);
  const consent = lead.consent || {};
  const from = lead.attribution || {};
  return {
    ...row,
    notes: lead.notes || '',
    marketingConsent: consent.marketing === true,
    consentAt: iso(consent.at),
    attribution: {
      source: orNull(from.source),
      medium: orNull(from.medium),
      campaign: orNull(from.campaign),
      referrerHost: orNull(from.referrerHost),
      embedded: from.embedded === true,
    },
    customerValue: num(lead.customerValue),
    currency: orNull(lead.currency),
    events: (lead.events || []).map((e) => ({ type: e.type, at: iso(e.at), data: e.data || null })),
    audits: audits.map((a) => {
      const facts = factsOf(a);
      return {
        id: String(a._id), state: a.status, score: facts.score, named: facts.named, measured: facts.measured, createdAt: iso(a.createdAt), finishedAt: iso(a.finishedAt),
      };
    }),
    report: shown ? toReport(shown, {
      url,
      failedReason: newest.status === 'failed' ? (newest.error && newest.error.message) || 'The audit did not finish.' : null,
    }) : null,
    failedRun: shown && shown !== newest && newest.status === 'failed' ? { at: iso(newest.finishedAt || newest.createdAt) } : null,
    outreach: canWrite ? outreachFor({ lead, audit: shown, agencyName, url }) : null,
    baseline,
  };
}

module.exports = {
  toRows, toDetail, isHot, hotFilter, outreachFor, agencyNameFor, baselineFor, reportUrlOf, AUDIT_FIELDS, wordCount,
};
