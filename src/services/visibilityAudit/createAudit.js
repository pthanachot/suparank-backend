'use strict';

/**
 * AI Audits: start one audit, or save a lead that waits (aud/SPEC.md D7, D8,
 * D9, D13). The one door for the public form, the agency's dialog, a batch
 * line and the "Run" button.
 *
 * Order: check the input, the organization, "do not contact" -> an audit that
 * runs already -> an answer of the last 24 hours -> save the lead -> the
 * public caps (gate) -> take the allowance -> save the audit -> start.
 *
 * The same business is paid for once at a time, whoever asks. The agency gets
 * the audit that runs. A visitor, and a lead of its own, gets an own row that
 * follows it and a copy of its report (queue.endFollowers). Answers are only
 * shared when the own questions are the same and the agency changed nothing.
 *
 * An email address is not a login. A form that comes again gets the old link
 * only from the same browser (it sends its token) or within a minute from the
 * same address. Everybody else gets an own lead and an own link.
 *
 * What can go wrong between two steps:
 *  - The lead is saved first and as `waiting`, so a crash leaves a lead with a
 *    Run button, never a visitor who is lost.
 *  - The allowance is taken before the row exists, so an insert that fails
 *    gives it back here (allowance.release with the funding we hold).
 *  - Two requests at once both get this far. The unique indexes on the active
 *    dedupeKey and lead let one row in; the other request gives everything back
 *    and joins the winner.
 *  - The insert can land while its answer is lost. The row is looked up before
 *    anything is given back.
 *
 * Never logs the email, the website or a question.
 */

const crypto = require('node:crypto');
const mongoose = require('mongoose');
const Organization = require('../../models/Organization');
const VisibilityAudit = require('../../models/VisibilityAudit');
const VisibilityAuditLead = require('../../models/VisibilityAuditLead');
const reportEmailService = require('../reportEmailService');
const allowance = require('./allowance');
const config = require('./config');
const events = require('./events');
const leadState = require('./leadState');
const pipeline = require('./pipeline');
const queue = require('./queue');
const { readInput, readContact, readConsent, readAttribution } = require('./input');
const { siteOf } = require('./names');
const { sign } = require('./proof');

const LOG = '[visibility-audit]';
/** The fields a caller needs of an audit that exists already: never the answers. */
const LIGHT = '-answers -site -result -brand';

const coded = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const idOf = (doc) => (doc && doc._id) || doc;
const isDuplicateKey = (err) => Boolean(err && err.code === 11000);
/** For the log. A validation error quotes what the visitor typed. */
const why = (err) => (err && err.name === 'ValidationError' ? 'validation failed' : err && err.message);

/** "Plumber  " and "plumber" are one service. */
const plain = (v) => String(v || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** The same business, service and place. */
const sameJob = (a, b) => a.host === b.host && plain(a.service) === plain(b.service)
  && plain(a.area) === plain(b.area) && a.countryCode === b.countryCode;

const questionsOf = (input) => [...new Set((input.customQuestions || []).map(plain))].sort();
/** Nobody reads a question here that somebody else typed. */
const sameQuestions = (a, b) => JSON.stringify(questionsOf(a)) === JSON.stringify(questionsOf(b));
const hasEdits = (edits) => Boolean(edits && (edits.note || edits.videoUrl || (edits.hiddenRivals || []).length));

/** What may run once at a time. `own`: a lead whose report carries the agency's changes, so nobody can share it. */
function dedupeKeyFor({ orgId, input, own = null }) {
  const parts = [String(orgId), input.host, plain(input.service), plain(input.area), input.countryCode, questionsOf(input), own];
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** Who sent the form, as a keyed hash: not an address anybody can read. */
const senderKeyOf = ({ orgId, email, address }) => (address
  ? sign('visibility-audit-sender', [orgId, email, address].join('|')) : null);

/**
 * The visitor's progress link. Made from the audit id with our secret instead
 * of at random, so a second submit of the same form gets the same link while
 * only the hash is stored.
 */
const statusTokenFor = (auditId) => sign('visibility-audit-status', String(auditId));

function statusTokenOf(audit) {
  const token = statusTokenFor(audit._id);
  return VisibilityAudit.hashToken(token) === audit.statusTokenHash ? token : null;
}

const answer = (lead, audit, extra = {}) => ({
  lead, audit, statusToken: audit ? statusTokenOf(audit) : null, waitingReason: null, reused: false, duplicate: false, ...extra,
});

// ─── Checks ─────────────────────────────────────────────────────────────────

async function assertOrgActive(orgId) {
  const org = await Organization.findById(orgId).select('lifecycleStatus').lean();
  if (!org || (org.lifecycleStatus && org.lifecycleStatus !== 'active')) {
    throw coded(409, 'ORG_INACTIVE', 'New audits cannot be started for this account right now.');
  }
}

/** The business used "Remove this report" (D13), for this host or its main site. */
async function assertMayContact(orgId, host, visitor) {
  const hosts = [...new Set([host, siteOf(host)].filter(Boolean))];
  if (!(await VisibilityAuditLead.exists({ organizationId: orgId, host: { $in: hosts }, doNotContact: true }))) return;
  throw coded(409, 'DO_NOT_CONTACT', visitor
    ? 'We cannot check this website. Please contact us if you think this is a mistake.'
    : 'This business asked not to be contacted, so it cannot be audited again.', { field: 'website' });
}

// ─── What exists already ────────────────────────────────────────────────────

const activeAudit = (filter) => VisibilityAudit.findOne({ ...filter, active: true }).select(LIGHT).lean();

/**
 * An open audit of the same business, or null.
 * @param {boolean} [any] also with other questions: the agency may read them all
 */
async function openJob({ orgId, input, any = false }) {
  const rows = await VisibilityAudit.find({
    organizationId: orgId, active: true, follows: null, 'input.host': input.host,
  }).select(LIGHT).sort({ createdAt: 1 }).lean();
  return rows.find((a) => sameJob(a.input, input) && (any || (sameQuestions(a.input, input) && !hasEdits(a.edits)))) || null;
}

/** A finished audit of the same business from the last 24 hours, or null (D9). */
async function reusableAudit({ orgId, input }) {
  const since = new Date(Date.now() - config.REUSE_WINDOW_MS);
  const rows = await VisibilityAudit.find({
    organizationId: orgId,
    // createdAt only narrows the index scan. startedAt is when the engines
    // were asked, and a copy keeps it: no answer is ever older than a day.
    createdAt: { $gte: new Date(since.getTime() - config.REUSE_WINDOW_MS) },
    startedAt: { $gte: since },
    status: 'done',
    'input.host': input.host,
    // A report without a score gets a new chance, and one that was turned off
    // is not handed out again.
    'result.score.value': { $ne: null },
    revokedAt: null,
  }).select('input startedAt edits').sort({ createdAt: -1 }).limit(20).lean();
  const hit = rows.find((a) => sameJob(a.input, input)
    && (!input.businessName || plain(a.input.businessName) === plain(input.businessName))
    && sameQuestions(a.input, input) && !hasEdits(a.edits));
  return hit ? VisibilityAudit.findById(hit._id).lean() : null;
}

/** Leads with the same email and business, newest first. That does not say who sent them. */
async function leadsOfForm({ orgId, input, email }) {
  const rows = await VisibilityAuditLead.find({ organizationId: orgId, source: 'form', email, host: input.host })
    .select('+sentFrom').sort({ createdAt: -1 }).limit(10).lean();
  const since = Date.now() - config.REUSE_WINDOW_MS;
  return rows.filter((l) => sameJob(l, input)
    && (l.waiting || (l.latest && l.latest.state === 'failed') || new Date(l.createdAt).getTime() > since));
}

/**
 * No unit was left. Two tabs at once: the other one may have the last unit and
 * be about to save its audit. Look again for a moment, but only when there is
 * another new lead for this website.
 */
async function openJobSoon({ orgId, input, leadId }) {
  const twin = { organizationId: orgId, host: input.host, _id: { $ne: leadId }, createdAt: { $gte: new Date(Date.now() - 10 * 1000) } };
  for (let tries = 0; ; tries += 1) {
    const found = await openJob({ orgId, input });
    if (found || tries >= 5 || !(await VisibilityAuditLead.exists(twin))) return found;
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
}

/** Did this browser send that lead? Its token says so, or the same address a moment ago. */
async function isSameSender(lead, { sentKey, token }) {
  const { key, at } = lead.sentFrom || {};
  if (sentKey && key === sentKey && Date.now() - new Date(at).getTime() < config.PUBLIC_LIMITS.sameSenderMs) return true;
  return Boolean(typeof token === 'string' && token
    && await VisibilityAudit.exists({ statusTokenHash: VisibilityAudit.hashToken(token), leadId: lead._id }));
}

// ─── The lead ───────────────────────────────────────────────────────────────

const freshLead = (id) => VisibilityAuditLead.findById(id).lean();
const consentRow = (consent) => ({ ...consent, at: consent.text || consent.marketing ? new Date() : null });
const logConsent = (consent, verified) => ({ consentLog: { $each: [{ ...consent, at: new Date(), verified }], $slice: -20 } });

async function saveLead({ orgId, source, userId, input, contact, consent, attribution, sentKey }) {
  const { host, businessName, service, area, countryCode, customQuestions } = input;
  const lead = await VisibilityAuditLead.create({
    organizationId: orgId,
    source,
    host, businessName, service, area, countryCode, customQuestions,
    ...contact,
    consent: consentRow(consent),
    ...(source === 'form' ? { consentLog: [{ ...consent, at: new Date(), verified: true }] } : {}),
    ...(sentKey ? { sentFrom: { key: sentKey, at: new Date() } } : {}),
    attribution,
    waiting: true,
    waitingReason: 'budget',
    createdBy: userId,
  });
  return lead.toObject();
}

/** The same person again: the newest choice counts, the older ones stay in the log, empty fields are filled. */
async function refreshLead(lead, { input, contact, consent }) {
  const set = { consent: consentRow(consent) };
  if (!lead.contactName && contact.contactName) set.contactName = contact.contactName;
  if (!lead.phone && contact.phone) set.phone = contact.phone;
  if (input.customQuestions.length) set.customQuestions = input.customQuestions;
  return VisibilityAuditLead.findByIdAndUpdate(lead._id, { $set: set, $push: logConsent(consent, true) }, { new: true }).lean();
}

/** Over the day's number of notices the lead is only saved: no email, no notice, no webhook. */
async function tellWaiting(lead, gate) {
  let loud = true;
  // When the counter cannot be read the agency hears about it: a real lead matters more.
  try { loud = !gate || !(await gate('waiting')).reason; } catch { /* told */ }
  if (loud) {
    events.onLeadCreated(lead);
    return;
  }
  await events.pushEvent(lead._id, 'submitted', { once: 'lead' });
  await events.pushEvent(lead._id, 'waiting', { data: { reason: lead.waitingReason }, once: 'lead' });
}

/** The lead stays without an audit, the agency sees why (D8). */
async function keepWaiting(lead, reason, { created = false, gate = null } = {}) {
  const saved = (await VisibilityAuditLead.findByIdAndUpdate(
    lead._id, { $set: { waiting: true, waitingReason: reason } }, { new: true },
  ).lean()) || lead;
  if (created) await tellWaiting(saved, gate).catch((err) => console.error(`${LOG} timeline write failed:`, why(err)));
  return answer(saved, null, { waitingReason: reason });
}

// ─── The audit row ──────────────────────────────────────────────────────────

function newRow({ _id, orgId, lead, userId, revealMode, input, dedupeKey, priority, edits }) {
  const reportToken = VisibilityAudit.newToken();
  return {
    _id,
    organizationId: orgId,
    leadId: lead._id,
    source: lead.source,
    userId,
    revealMode,
    statusTokenHash: VisibilityAudit.hashToken(statusTokenFor(_id)),
    reportTokenHash: VisibilityAudit.hashToken(reportToken),
    reportTokenEnc: reportEmailService.sealSecret(reportToken),
    input,
    dedupeKey,
    priority,
    ...(edits ? { edits } : {}),
  };
}

/** What the agency wrote and hid on the last report of this lead: it moves to the new one. */
async function editsToKeep(leadId) {
  const last = await VisibilityAudit.findOne({ leadId, status: 'done' }).sort({ createdAt: -1 }).select('edits').lean();
  if (!last) return { fresh: false, edits: null };
  const { note = null, videoUrl = null, hiddenRivals = [] } = last.edits || {};
  return { fresh: true, edits: hasEdits(last.edits) ? { note, videoUrl, hiddenRivals } : null };
}

function limitError({ reason, usage }) {
  const extra = { usage, overflowCredits: usage.overflowCredits };
  if (reason === 'credits') {
    return coded(402, 'INSUFFICIENT_CREDITS', `You need ${config.CREDITS_PER_AUDIT} credits for one more audit. Buy credits to go on.`, { ...extra, required: config.CREDITS_PER_AUDIT });
  }
  const message = !usage.limit ? 'Your plan has no audits left.'
    : usage.period === 'lifetime' ? 'You have used the audit of your plan.'
      : `You have used all ${usage.limit} audits of this month.`;
  return coded(429, 'QUOTA_EXCEEDED', message, extra);
}

// ─── createAudit ────────────────────────────────────────────────────────────

/**
 * @param {object} p
 * @param {object|string} p.org organization or its id; its state is read again
 * @param {'form'|'agency'} [p.source] not needed with existingLead
 * @param {string|null} [p.userId] the agency user. null = a visitor started it
 * @param {object} [p.input] see input.readInput; with existingLead the missing fields come from the lead
 * @param {object} [p.contact] @param {object} [p.consent] @param {object} [p.attribution] for a new lead
 * @param {'page'|'email'} [p.revealMode]
 * @param {number} [p.priority] 0 visitor, 1 agency, 2 batch
 * @param {boolean} [p.useCredits] pay with credits when the allowance is used up. Ignored for visitors
 * @param {object} [p.existingLead] run a waiting lead, or a new check of a lead
 * @param {'wait'|'refuse'} [p.onLimit] keep a waiting lead, or throw. Default: wait for visitors, refuse for users
 * @param {(what: 'run'|'reuse'|'waiting') => Promise<{ reason: 'daily_cap'|'budget'|null, release?: () => Promise }>} [p.gate]
 *   the public caps. run: an audit would really start. reuse: a report from
 *   answers we have or that are on their way. waiting: a lead without an audit,
 *   where a reason means "save it, but tell nobody"
 * @param {{ address?: string, token?: string }} [p.sender] the visitor's address, and the token this browser holds
 * @returns {Promise<{ lead, audit, statusToken, waitingReason, reused, duplicate }>}
 * @throws {{ status, code, message, field?, usage?, overflowCredits? }}
 */
async function createAudit({
  org, source, userId = null, input: rawInput, contact: rawContact, consent: rawConsent, attribution: rawAttribution,
  revealMode = 'page', priority, useCredits = false, existingLead = null, onLimit, gate = null, sender = null,
} = {}) {
  const orgId = idOf(org);
  const visitor = !userId;
  const waits = (onLimit || (visitor ? 'wait' : 'refuse')) === 'wait';

  let lead = null;
  if (existingLead) {
    lead = await VisibilityAuditLead.findOne({ _id: idOf(existingLead), organizationId: orgId }).lean();
    if (!lead) throw coded(404, 'LEAD_NOT_FOUND', 'This lead does not exist any more.');
  }
  const leadSource = lead ? lead.source : source;
  const typedBy = { source: visitor ? 'form' : 'agency' };
  const given = Object.fromEntries(Object.entries(rawInput || {}).filter(([, v]) => v !== undefined && v !== null));
  const input = readInput(lead ? {
    host: lead.host, businessName: lead.businessName, service: lead.service, area: lead.area, countryCode: lead.countryCode, ...given,
  } : given, typedBy);
  // Checked when they were typed. The name we know now could refuse them, and
  // "Run" has no field to correct them in; researchProspect leaves those out.
  if (lead && !given.questions) input.customQuestions = lead.customQuestions || [];
  const contact = lead ? null : readContact(rawContact, { source: leadSource });
  const consent = readConsent(rawConsent);

  await assertOrgActive(orgId);
  await assertMayContact(orgId, input.host, visitor);

  let created = false;
  let fresh = false; // a new check of a lead that has a report: ask again
  let edits = null;
  let unproven = null; // a waiting lead with this email, from somebody we cannot tell apart
  const form = !lead && leadSource === 'form';
  const who = form ? { sentKey: senderKeyOf({ orgId, email: contact.email, address: sender && sender.address }), token: sender && sender.token } : {};
  if (lead) {
    const own = await activeAudit({ leadId: lead._id });
    if (own) return answer(lead, own, { duplicate: true });
    ({ fresh, edits } = await editsToKeep(lead._id));
    if (input.customQuestions.join('\n') !== (lead.customQuestions || []).join('\n')) {
      await VisibilityAuditLead.updateOne({ _id: lead._id }, { $set: { customQuestions: input.customQuestions } });
    }
  } else if (!form) {
    // The agency asks for a business that is being checked: that audit is the answer.
    const open = await openJob({ orgId, input, any: !input.customQuestions.length });
    if (open) return answer(await freshLead(open.leadId), open, { duplicate: true });
  } else {
    const known = await leadsOfForm({ orgId, input, email: contact.email });
    let before = null;
    for (const l of known) if (!before && await isSameSender(l, who)) before = l;
    if (!before) unproven = known.find((l) => l.waiting) || null;
    if (before) {
      const own = await activeAudit({ leadId: before._id })
        || await VisibilityAudit.findOne({
          leadId: before._id, status: 'done', revokedAt: null, startedAt: { $gte: new Date(Date.now() - config.REUSE_WINDOW_MS) },
        }).sort({ createdAt: -1 }).select(LIGHT).lean();
      lead = await refreshLead(before, { input, contact, consent });
      // They have their report, or it is being made. Same link again.
      if (own && lead) return answer(lead, own, { duplicate: true, reused: own.status === 'done' });
    }
  }

  const reusable = fresh ? null : await reusableAudit({ orgId, input });
  const open = reusable ? null : await openJob({ orgId, input });
  // An owner switch, not a limit of this agency.
  if (!reusable && !open && !waits && !config.available()) throw coded(503, 'AUDITS_PAUSED', 'New audits are paused. Please try again later.');

  if (!lead) {
    lead = await saveLead({ orgId, source: leadSource, userId, input, contact, consent, attribution: readAttribution(rawAttribution), sentKey: who.sentKey });
    created = true;
  }

  const _id = new mongoose.Types.ObjectId();
  const dedupeKey = dedupeKeyFor({ orgId, input, own: edits ? String(lead._id) : null });
  const row = () => newRow({ _id, orgId, lead, userId, revealMode, input, dedupeKey, priority: priority ?? (visitor ? 0 : 1), edits });
  let opened = null;
  let funding = null;
  let unsure = false; // the audit row may exist, so its lead must stay
  /** Give back everything this call took and will not use. */
  const undo = async () => {
    const [gateUsed, fundingUsed] = [opened, funding];
    opened = null;
    funding = null;
    if (fundingUsed) {
      await allowance.release(_id, { orgId, funding: fundingUsed })
        .catch((err) => console.error(`${LOG} could not give the allowance back for audit ${_id}:`, why(err)));
    }
    if (gateUsed && gateUsed.release) {
      await gateUsed.release().catch((err) => console.error(`${LOG} could not give a public start back:`, why(err)));
    }
  };
  const dropNewLead = () => created && !unsure && VisibilityAuditLead.deleteOne({ _id: lead._id, latestAuditId: null })
    .catch((err) => console.error(`${LOG} could not remove an unused lead:`, why(err)));
  const wait = async (reason) => {
    // The same request waits already, from before or from a click at the same
    // moment (the older lead stays). One is enough, and what they ticked now is
    // kept beside the first answer, not instead of it.
    const twin = created && form ? unproven || (await leadsOfForm({ orgId, input, email: contact.email }))
      .find((l) => l.waiting && String(l._id) < String(lead._id)) : null;
    if (twin) {
      const same = await VisibilityAuditLead.findOneAndUpdate({ _id: twin._id, waiting: true }, { $push: logConsent(consent, false) }, { new: true }).lean();
      if (same) {
        await dropNewLead();
        return answer(same, null, { waitingReason: same.waitingReason });
      }
    }
    return keepWaiting(lead, reason, { created, gate });
  };
  /** The row is saved: nothing after this may turn the answer into an error. */
  const link = async (audit) => {
    try {
      await leadState.attach(lead._id, audit);
      // The name that was found on the website, like at the end of a run.
      if (audit.status === 'done') await leadState.done(audit);
      return (await freshLead(lead._id)) || lead;
    } catch (err) {
      // The claim links the lead again (leadState.running).
      console.error(`${LOG} could not link audit ${_id} to its lead:`, why(err));
      return lead;
    }
  };

  /** Join an audit of the same business that is open, or was a moment ago. */
  const join = async (other) => {
    if (String(other.leadId) === String(lead._id)) return answer((await freshLead(lead._id)) || lead, other, { duplicate: true });
    if (created) {
      const theirs = await VisibilityAuditLead.findById(other.leadId).select('+sentFrom').lean();
      // A double click, or the agency's own second try.
      const mine = theirs && (visitor
        ? theirs.source === 'form' && theirs.email === contact.email && await isSameSender(theirs, who)
        : true);
      if (mine) {
        await dropNewLead();
        return answer(theirs, other, { duplicate: true });
      }
    }
    if (gate) {
      opened = await gate('reuse');
      if (opened.reason) return wait(opened.reason);
    }
    let audit;
    try {
      audit = (await VisibilityAudit.create({ ...row(), dedupeKey: `follow:${_id}`, follows: other._id })).toObject();
    } catch (err) {
      const own = isDuplicateKey(err) && await activeAudit({ leadId: lead._id });
      if (!own) throw err;
      await undo();
      return answer((await freshLead(lead._id)) || lead, own, { duplicate: true });
    }
    opened = null;
    const saved = await link(audit);
    if (created) events.onLeadCreated(saved);
    // Somebody is watching now: the audit they wait for goes first.
    if (visitor) {
      await VisibilityAudit.updateOne({ _id: other._id, status: 'queued' }, { $min: { priority: 0 } })
        .catch((err) => console.error(`${LOG} could not move an audit up:`, why(err)));
    }
    // It may have ended while this row was written.
    await queue.endFollowers(other._id);
    queue.kick();
    return answer(saved, audit);
  };

  try {
    if (reusable) {
      if (gate) {
        opened = await gate('reuse');
        if (opened.reason) return await wait(opened.reason);
      }
      const audit = (await VisibilityAudit.create({ ...row(), ...pipeline.copyOf(reusable) })).toObject();
      opened = null;
      const saved = await link(audit);
      Promise.resolve(created && events.onLeadCreated(saved)).then(() => events.onDone(audit));
      return answer(saved, audit, { reused: true });
    }
    if (open) return await join(open);
    if (!config.available()) return await wait('budget');
    if (gate) {
      opened = await gate('run');
      if (opened.reason) return await wait(opened.reason);
    }

    const reserved = await allowance.reserve({ orgId, userId, useCredits: !visitor && useCredits === true, auditId: _id });
    if (!reserved.ok) {
      await undo();
      // The last unit may have gone to the same business a moment ago.
      const other = await openJobSoon({ orgId, input, leadId: lead._id });
      if (other) return await join(other);
      if (waits) return await wait('allowance');
      throw limitError(reserved);
    }
    funding = reserved.funding;

    let audit;
    try {
      audit = (await VisibilityAudit.create({ ...row(), funding, tier: reserved.tier })).toObject();
    } catch (err) {
      if (!isDuplicateKey(err)) {
        // The row may be there and only the answer got lost. When we cannot
        // look, nothing is given back: the unit could belong to a live audit.
        try {
          audit = await VisibilityAudit.findById(_id).select(LIGHT).lean();
        } catch (e) {
          console.error(`${LOG} could not check audit ${_id} after a failed write, its funding stays:`, why(e));
          funding = null;
          unsure = true;
        }
        if (!audit) {
          await undo();
          throw err;
        }
      } else {
        await undo();
        // Another request was faster. Its audit may even have ended by now.
        const winner = await activeAudit({ leadId: lead._id }) || await activeAudit({ dedupeKey })
          || await VisibilityAudit.findOne({ dedupeKey }).sort({ createdAt: -1 }).select(LIGHT).lean();
        if (!winner) throw err;
        return await join(winner);
      }
    }
    opened = null;
    funding = null;

    const saved = await link(audit);
    if (created) events.onLeadCreated(saved);
    queue.kick();
    return answer(saved, audit);
  } catch (err) {
    await undo();
    if (waits) {
      // A visitor is never lost to a problem on our side.
      console.error(`${LOG} audit not started, the lead waits:`, why(err));
      return wait('budget');
    }
    await dropNewLead();
    if (err.status) throw err;
    console.error(`${LOG} could not start an audit:`, why(err));
    throw coded(503, 'TRY_AGAIN', 'The audit could not be started. Please try again in a moment.', { retryAfter: 10 });
  }
}

/** The sender hash is good for a minute (isSameSender), so none is kept for longer than a day. */
async function forgetSenders({ now = new Date() } = {}) {
  const old = { 'sentFrom.at': { $lt: new Date(now.getTime() - config.REUSE_WINDOW_MS) } };
  // timestamps off: nobody touched these leads (retention.js reads updatedAt).
  const r = await VisibilityAuditLead.updateMany(old, { $unset: { sentFrom: '' } }, { timestamps: false });
  return r.modifiedCount;
}

module.exports = { createAudit, statusTokenFor, dedupeKeyFor, forgetSenders };
