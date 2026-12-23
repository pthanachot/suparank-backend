'use strict';

/**
 * AI Audits: the agency's leads and the audits it starts (aud/SPEC.md
 * sections 1 and 4).
 *
 * Every read and write names the organization, so an id of another agency
 * reads as "does not exist". Starting an audit is createAudit.js; the lead's
 * `latest` belongs to leadState.js and its timeline to events.js.
 *
 * Failures are refusals ({ status, code, message, extra }) that the controller
 * answers as they are.
 */

const VisibilityAudit = require('../../models/VisibilityAudit');
const VisibilityAuditDelivery = require('../../models/VisibilityAuditDelivery');
const VisibilityAuditLead = require('../../models/VisibilityAuditLead');
const { normalizeDomainInput } = require('../aiTrackerBrandProfile');
const reportEmailService = require('../reportEmailService');
const allowance = require('./allowance');
const brand = require('./brand');
const config = require('./config');
const createAuditService = require('./createAudit');
const csv = require('./csv');
const events = require('./events');
const input = require('./input');
const leadState = require('./leadState');
const leadView = require('./leadView');
const pageSettings = require('./pageSettings');
const pdf = require('./pdf');
const { marketOf, templateQuestions } = require('./questions');
const {
  refusal, invalid, isPlainObject, readLine, readText, readHttpsUrl, readEmail, readCountry, readBoolean, readChoice,
} = require('./agencyInput');

const PAGE_SIZE = 25;
const SEARCH_MAX = 200;
const NOTES_MAX = 4000;
const NOTE_MAX = 1200;
const VIEWS = ['all', 'new', 'hot', 'waiting', 'converted'];
const SOURCES = ['form', 'agency'];
const STATUSES = ['new', 'contacted', 'booked', 'won', 'lost'];
const EXPORT_BATCH = 500;

/** Leads the agency still has (an emptied "do not contact" row is not one). */
const mine = (orgId, more = {}) => ({ organizationId: orgId, deletedAt: null, ...more });

const leadGone = () => refusal(404, 'LEAD_NOT_FOUND', 'This lead does not exist any more.');
const auditGone = () => refusal(404, 'AUDIT_NOT_FOUND', 'This report does not exist any more.');

async function findLead(orgId, leadId) {
  const lead = await VisibilityAuditLead.findOne(mine(orgId, { _id: leadId })).lean();
  if (!lead) throw leadGone();
  return lead;
}

const detailOf = async (org, leadId) => leadView.toDetail(org, await findLead(org._id, leadId));

// ─── List ───────────────────────────────────────────────────────────────────

/** New, and there is something to do: not one that waits, failed or asked for no contact. */
const NEW = { status: 'new', waiting: { $ne: true }, doNotContact: { $ne: true }, 'latest.state': { $ne: 'failed' } };

const VIEW_FILTERS = {
  all: () => ({}),
  new: () => NEW,
  hot: (now) => leadView.hotFilter(now),
  waiting: () => ({ waiting: true }),
  converted: () => ({ convertedWorkspaceId: { $ne: null } }),
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Business, website, email or contact name. A pasted address finds its host. */
function searchFilter(value) {
  const q = typeof value === 'string' ? value.trim().slice(0, SEARCH_MAX) : '';
  if (!q) return null;
  const like = (s) => ({ $regex: escapeRegex(s), $options: 'i' });
  return {
    $or: [
      { businessName: like(q) },
      { host: like(normalizeDomainInput(q) || q) },
      { email: like(q) },
      { contactName: like(q) },
    ],
  };
}

/** A query value that must be one of a list. Missing or empty: no filter. */
function choiceOf(value, choices, field) {
  return value === undefined || value === '' ? null : readChoice(value, choices, field);
}

/** GET leads. A page past the end answers the last page. */
async function list(org, query = {}, { now = Date.now() } = {}) {
  const view = choiceOf(query.view, VIEWS, 'view') || 'all';
  const status = choiceOf(query.status, STATUSES, 'status');
  const source = choiceOf(query.source, SOURCES, 'source');
  const parts = [VIEW_FILTERS[view](now), status && { status }, source && { source }, searchFilter(query.q)].filter(Boolean);
  const filter = mine(org._id, { $and: parts });

  const total = await VisibilityAuditLead.countDocuments(filter);
  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const asked = /^\d{1,6}$/.test(String(query.page ?? '')) ? Number(query.page) : 1;
  const page = Math.min(Math.max(1, asked), lastPage);
  const rows = total === 0 ? [] : await VisibilityAuditLead.find(filter)
    .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean();
  return { leads: await leadView.toRows(org._id, rows, { now }), total, page, pageSize: PAGE_SIZE };
}

// ─── Overview ───────────────────────────────────────────────────────────────

const countIf = (condition) => ({ $sum: { $cond: [condition, 1, 0] } });

async function countLeads(orgId, now) {
  const [[sums], fresh, hot, reports] = await Promise.all([
    VisibilityAuditLead.aggregate([
      { $match: mine(orgId) },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          waiting: countIf({ $eq: ['$waiting', true] }),
          opened: countIf({ $gt: ['$reportViews', 0] }),
          booked: countIf({ $ne: [{ $ifNull: ['$bookingClickedAt', null] }, null] }),
          converted: countIf({ $ne: [{ $ifNull: ['$convertedWorkspaceId', null] }, null] }),
        },
      },
    ]),
    VisibilityAuditLead.countDocuments(mine(orgId, NEW)),
    VisibilityAuditLead.countDocuments(mine(orgId, leadView.hotFilter(now))),
    // Leads with a report, so "opened" and "clients" are parts of it.
    VisibilityAudit.aggregate([
      { $match: { organizationId: orgId, status: 'done' } },
      { $group: { _id: '$leadId' } },
      { $count: 'n' },
    ]),
  ]);
  const s = sums || {};
  return {
    leads: { total: s.total || 0, new: fresh, waiting: s.waiting || 0, hot },
    funnel: { reports: (reports[0] && reports[0].n) || 0, opened: s.opened || 0, booked: s.booked || 0, converted: s.converted || 0 },
  };
}

/** GET overview. The first visit makes the page row (not live). */
async function overview({ org, userId }, { now = Date.now() } = {}) {
  const [row, plan] = await Promise.all([pageSettings.ensurePage(org, userId), pageSettings.planFor(org._id)]);
  const [usage, page, counts, pdfAvailable] = await Promise.all([
    allowance.getUsage(org._id),
    pageSettings.toSettings(row, { org, plan, userId }),
    countLeads(org._id, now),
    pdf.pdfAvailable(),
  ]);
  const seen = row.funnel || {};
  const answering = new Set(config.availableEngines().map((e) => e.id));
  return {
    usage,
    plan,
    page,
    funnel: { views: seen.views || 0, step2: seen.step2 || 0, submitted: seen.submitted || 0, ...counts.funnel },
    leads: counts.leads,
    engines: config.ENGINES.map((e) => ({ id: e.id, label: e.label, available: answering.has(e.id) })),
    questionCount: config.QUESTION_COUNT,
    pdfAvailable,
    available: config.available(),
  };
}

// ─── Change and delete ──────────────────────────────────────────────────────

/** Private notes stay as they were typed. */
function readNotes(value) {
  if (value === null) return '';
  if (typeof value !== 'string') throw invalid('notes', 'Enter text here.');
  if (value.length > NOTES_MAX) throw invalid('notes', `Use ${NOTES_MAX.toLocaleString('en-US')} characters or fewer.`);
  return value.replace(/\u0000/g, '');
}

function readLeadUpdate(body) {
  if (!isPlainObject(body)) throw refusal(400, 'VALIDATION', 'Send the fields to change.');
  const set = {};
  if (body.notes !== undefined) set.notes = readNotes(body.notes);
  if (body.businessName !== undefined) set.businessName = readLine(body.businessName, 120, 'businessName');
  if (body.contactName !== undefined) set.contactName = readLine(body.contactName, 80, 'contactName');
  if (body.email !== undefined) set.email = readEmail(body.email, 'email');
  if (body.phone !== undefined) set.phone = readLine(body.phone, 40, 'phone');
  // The rules of the form, for the fields that were sent.
  input.readContact({ contactName: set.contactName, email: set.email, phone: set.phone }, { source: 'agency' });
  return set;
}

/**
 * PUT lead. A new status is a line in the timeline. `notesBefore`, optional: the
 * text the person started from. When somebody else changed the notes since,
 * nothing is saved and the answer is 409 NOTES_CHANGED with the notes of now.
 */
async function update({ org, leadId, userId, body }) {
  const set = readLeadUpdate(body);
  const status = body.status === undefined ? null : readChoice(body.status, STATUSES, 'status');
  const before = set.notes === undefined || body.notesBefore === undefined ? null : readNotes(body.notesBefore);
  await findLead(org._id, leadId);
  if (Object.keys(set).length) {
    // The new text counts as "before" too: a save that is sent twice is no conflict.
    const same = before === null ? {} : { notes: { $in: [before, set.notes, ...(before === '' ? [null] : [])] } };
    const r = await VisibilityAuditLead.updateOne(mine(org._id, { _id: leadId, ...same }), { $set: set }, { runValidators: true });
    if (before !== null && r.matchedCount === 0) {
      const { notes } = await findLead(org._id, leadId);
      throw refusal(409, 'NOTES_CHANGED', 'Somebody else changed this note. Read it before you save yours.', { field: 'notes', notes: notes || '' });
    }
  }
  if (status) {
    // The old value comes from the write itself: two quick changes give two true lines.
    const old = await VisibilityAuditLead.findOneAndUpdate(
      mine(org._id, { _id: leadId, status: { $ne: status } }), { $set: { status } },
    ).select('status').lean();
    if (old) await events.pushEvent(leadId, 'status_changed', { userId, data: { from: old.status, to: status } });
  }
  return detailOf(org, leadId);
}

/** One list of what a delete clears, shared with the retention job. */
const { EMPTY_LEAD } = require('./retention');

/**
 * DELETE lead, with its audits (so the report link is dead) and webhook rows.
 * A business that asked for no contact is emptied and hidden instead: its
 * website must stay refused (D13). A client's workspace is not touched.
 */
async function remove({ org, leadId }) {
  const lead = await findLead(org._id, leadId);
  const own = { leadId: lead._id, organizationId: org._id };
  const running = () => refusal(409, 'AUDIT_RUNNING', 'The audit is still running. You can delete the lead when it ends.');
  if (await VisibilityAudit.exists({ ...own, active: true })) throw running();
  await VisibilityAudit.deleteMany({ ...own, active: { $ne: true } });
  // Somebody pressed Run in between: that audit needs its lead.
  if (await VisibilityAudit.exists({ ...own, active: true })) throw running();
  await VisibilityAuditDelivery.deleteMany(own);
  if (lead.doNotContact) {
    await VisibilityAuditLead.updateOne({ _id: lead._id, organizationId: org._id }, { $set: { ...EMPTY_LEAD, deletedAt: new Date() } });
  } else {
    await VisibilityAuditLead.deleteOne({ _id: lead._id, organizationId: org._id });
  }
  return { ok: true };
}

// ─── Export ─────────────────────────────────────────────────────────────────

/** The report link of these leads and the message to send with it, for links that open. */
async function reportsOf(orgId, leads, { links, agencyName }) {
  const byAudit = new Map(leads.filter((l) => l.latest && l.latest.state === 'done' && l.latestAuditId).map((l) => [String(l.latestAuditId), l]));
  if (!byAudit.size) return new Map();
  const audits = await VisibilityAudit.find({ _id: { $in: [...byAudit.keys()] }, organizationId: orgId, status: 'done', revokedAt: null })
    .select(leadView.AUDIT_FIELDS).lean();
  return new Map(audits.map((audit) => {
    const lead = byAudit.get(String(audit._id));
    const token = reportEmailService.openSecret(audit.reportTokenEnc);
    const reportUrl = token ? links.report(token) : null;
    return [String(lead._id), { reportUrl, outreach: leadView.outreachFor({ lead, audit, agencyName, url: reportUrl }) }];
  }));
}

/** Every lead as CSV, newest first. Answers the whole file: a failure never leaves half of one. */
async function exportCsv(org) {
  const [links, agencyName] = await Promise.all([brand.linksFor(org._id), leadView.agencyNameFor(org)]);
  const out = [csv.headerLine()];
  let batch = [];
  const flush = async () => {
    const reports = await reportsOf(org._id, batch, { links, agencyName });
    for (const lead of batch) out.push(csv.leadLine(lead, reports.get(String(lead._id))));
    batch = [];
  };
  const cursor = VisibilityAuditLead.find(mine(org._id)).select('-events').sort({ createdAt: -1, _id: -1 }).lean().cursor({ batchSize: EXPORT_BATCH });
  for await (const lead of cursor) {
    batch.push(lead);
    if (batch.length >= EXPORT_BATCH) await flush();
  }
  if (batch.length) await flush();
  return { filename: 'ai-audit-leads.csv', csv: out.join('') };
}

// ─── Start audits ───────────────────────────────────────────────────────────

/** POST questions/preview: what the audit would ask, from the templates. Free. */
function previewQuestions(body) {
  if (!isPlainObject(body)) throw refusal(400, 'VALIDATION', 'Send a service and a country.');
  const service = readLine(body.service, 80, 'service');
  if (!service) throw invalid('service', 'Enter a service, like plumber or dental clinic.');
  const area = readLine(body.area, 80, 'area');
  const { countryName, languageName } = marketOf(readCountry(body.countryCode, 'countryCode'));
  return { questions: templateQuestions({ service, area, countryName, languageName }).map((q) => q.text) };
}

const jobKey = (i) => [i.host, i.service, i.area || ''].join('|').normalize('NFKC').toLowerCase();

/**
 * A website that is in the list already is opened or checked again, not added
 * a second time: two rows split the status and the notes, and two people would
 * write to one business. "Do not contact" has its own answer in createAudit.
 * @returns {Promise<object|null>} the lead's id when this very check runs now (a double click)
 */
async function assertNotListed(org, job) {
  const listed = await VisibilityAuditLead.find(mine(org._id, { host: job.host }))
    .select('businessName doNotContact').sort({ createdAt: -1 }).lean();
  if (!listed.length || listed.some((l) => l.doNotContact)) return null;
  const running = await VisibilityAudit.find({ leadId: { $in: listed.map((l) => l._id) }, organizationId: org._id, active: true }).select('leadId input').lean();
  const same = running.find((a) => jobKey(a.input) === jobKey(job) && a.input.countryCode === job.countryCode
    && (!job.customQuestions.length || job.customQuestions.join('\n') === (a.input.customQuestions || []).join('\n')));
  if (same) return same.leadId;
  throw refusal(409, 'LEAD_EXISTS', 'You already have this business. Open it, or check it again.', {
    field: 'website', leadId: String(listed[0]._id), businessName: listed[0].businessName || null,
  });
}

/** POST audits: one business, now. */
async function start({ org, userId, body }) {
  if (!isPlainObject(body)) throw refusal(400, 'VALIDATION', 'Send the business to check.');
  const { website, businessName, service, area, countryCode, questions, email, contactName } = body;
  if (body.allowDuplicate !== true) {
    const running = await assertNotListed(org, input.readInput({ website, businessName, service, area, countryCode, questions }, { source: 'agency' }));
    if (running) return detailOf(org, running);
  }
  const { lead } = await createAuditService.createAudit({
    org,
    source: 'agency',
    userId,
    input: { website, businessName, service, area, countryCode, questions },
    contact: { email, contactName },
    priority: 1,
    useCredits: body.useCredits === true,
  });
  return detailOf(org, lead._id);
}

/** POST leads/:id/run: a lead that waits, or a new check. */
async function runLead({ org, leadId, userId, body }) {
  const existingLead = await findLead(org._id, leadId);
  const { lead } = await createAuditService.createAudit({
    org, userId, existingLead, priority: 1, useCredits: isPlainObject(body) && body.useCredits === true,
  });
  return detailOf(org, lead._id);
}

/** One line of a list. Answers 'started', 'waiting' or the reason it was left out. */
async function startLine({ org, userId, item, line, countryCode: usual, useCredits, seen, listed }) {
  if (!isPlainObject(item)) return { error: 'This line has no website.' };
  const { website, businessName, service, area, email, contactName, phone } = item;
  const countryCode = item.countryCode || usual;
  const job = input.readInput({ website, businessName, service, area, countryCode }, { source: 'agency' });
  const key = jobKey(job);
  if (seen.has(key)) return { error: `The same as line ${seen.get(key)}.` };
  seen.set(key, line);
  if (listed.has(job.host)) return { error: 'You already have this business in your list.' };
  const made = await createAuditService.createAudit({
    org,
    source: 'agency',
    userId,
    input: { website, businessName, service, area, countryCode },
    contact: { email, contactName, phone },
    priority: 2,
    useCredits,
    onLimit: 'wait',
  });
  if (made.duplicate) return { error: 'This business is being checked already.' };
  return { state: made.audit ? 'started' : 'waiting' };
}

/** Websites of these lines that were in the list before (not the "do not contact" ones: createAudit names those). */
async function listedHosts(orgId, items) {
  const hosts = items.map((item) => {
    try {
      return input.readHost(item.website);
    } catch {
      return null; // its line says what is wrong
    }
  }).filter(Boolean);
  return new Set(await VisibilityAuditLead.distinct('host', mine(orgId, { host: { $in: hosts }, doNotContact: { $ne: true } })));
}

/**
 * POST audits/batch: up to 25 businesses, one after the other, so the
 * allowance goes to the first lines. A line that fails is named in the answer
 * and never stops the others. Over the allowance: saved as waiting.
 */
async function startBatch({ org, userId, body }) {
  if (!isPlainObject(body) || !Array.isArray(body.items) || body.items.length === 0) throw invalid('items', 'Add at least one business.');
  if (body.items.length > config.BATCH_MAX) throw invalid('items', `Add up to ${config.BATCH_MAX} businesses at once.`);
  const countryCode = readCountry(body.countryCode, 'countryCode');
  if ((org.lifecycleStatus || 'active') !== 'active') {
    throw refusal(409, 'ORG_INACTIVE', 'New audits cannot be started for this account right now.');
  }

  const out = { started: 0, waiting: 0, rejected: [] };
  const seen = new Map();
  // Read once, before the first line: one business with two cities in this list is fine.
  const listed = await listedHosts(org._id, body.items);
  for (const [i, item] of body.items.entries()) {
    const line = i + 1;
    let result;
    try {
      result = await startLine({ org, userId, item, line, countryCode, useCredits: body.useCredits === true, seen, listed });
    } catch (err) {
      if (!err.status) console.error('[visibility-audit] a batch line failed:', err.name, err.code || '');
      result = { error: err.status ? err.message : 'We could not start this one. Try it again.' };
    }
    if (result.state) out[result.state] += 1;
    else out.rejected.push({ line, website: item && typeof item.website === 'string' ? item.website.trim().slice(0, 253) : '', error: result.error });
  }
  return out;
}

// ─── The report ─────────────────────────────────────────────────────────────

async function findReport(orgId, auditId, fields) {
  const audit = await VisibilityAudit.findOne({ _id: auditId, organizationId: orgId }).select(fields).lean();
  if (!audit || !(await VisibilityAuditLead.exists(mine(orgId, { _id: audit.leadId })))) throw auditGone();
  if (audit.status !== 'done') throw refusal(409, 'NOT_READY', 'The report is not ready yet.');
  return audit;
}

/** Names from the report only, so an old browser tab cannot fill the row with other text. */
function readHidden(value, audit) {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw invalid('hiddenRivals', 'Send the names as a list.');
  const known = new Set(((audit.result && audit.result.rivalsAll) || []).map((r) => r.name));
  return [...new Set(value)].filter((name) => known.has(name));
}

/** PUT edits: what the agency adds or hides before it sends the link. */
async function saveEdits({ org, auditId, body }) {
  if (!isPlainObject(body)) throw refusal(400, 'VALIDATION', 'Send the fields to change.');
  const audit = await findReport(org._id, auditId, 'leadId status result.rivalsAll');
  const set = {};
  if (body.note !== undefined) set['edits.note'] = readText(body.note, NOTE_MAX, 'note');
  if (body.videoUrl !== undefined) set['edits.videoUrl'] = readHttpsUrl(body.videoUrl, 'videoUrl');
  if (body.hiddenRivals !== undefined) set['edits.hiddenRivals'] = readHidden(body.hiddenRivals, audit);
  if (Object.keys(set).length) {
    const saved = await VisibilityAudit.findOneAndUpdate(
      { _id: audit._id, organizationId: org._id }, { $set: set }, { new: true, runValidators: true },
    ).select('-answers -site').lean();
    if (!saved) throw auditGone();
    // The list and the export show the top business too: the next visible one now.
    if (set['edits.hiddenRivals']) await leadState.done(saved);
  }
  return detailOf(org, audit.leadId);
}

/** POST link: turn the report link off or on. One the business removed stays off (D13). */
async function setLink({ org, auditId, body }) {
  const on = readBoolean(isPlainObject(body) ? body.on : undefined, 'on');
  const audit = await findReport(org._id, auditId, 'leadId status');
  const own = { _id: audit._id, organizationId: org._id };
  if (on) {
    const lead = await findLead(org._id, audit.leadId);
    const r = lead.doNotContact ? { matchedCount: 0 } : await VisibilityAudit.updateOne(
      { ...own, revokedBy: { $ne: 'prospect' } }, { $set: { revokedAt: null, revokedBy: null } },
    );
    if (r.matchedCount === 0) throw refusal(409, 'REMOVED_BY_PROSPECT', 'The business removed this report. The link stays off.');
  } else {
    await VisibilityAudit.updateOne({ ...own, revokedAt: null }, { $set: { revokedAt: new Date(), revokedBy: 'agency' } });
  }
  return detailOf(org, audit.leadId);
}

/** GET pdf. Answers { buffer, filename }. */
async function reportPdf({ org, auditId }) {
  const audit = await findReport(org._id, auditId, 'leadId status revokedAt reportTokenEnc input');
  return pdf.renderAuditPdf({ audit });
}

module.exports = {
  list, overview, detailOf, update, remove, exportCsv, previewQuestions, start, runLead, startBatch, saveEdits, setLink, reportPdf, findLead, mine, PAGE_SIZE,
};
