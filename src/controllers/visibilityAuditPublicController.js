'use strict';

/**
 * AI Audits, the prospect's side (aud/SPEC.md section 4, D7, D8, D11, D13).
 * Routes: routes/visibilityAuditPublicRoutes.js (flag, no-store, body size,
 * poll limits). Everything here is UNAUTHENTICATED.
 *
 *  - Whose page or report it is comes from the slug or the token, never from
 *    the visitor. On an agency's own domain only that agency's pages and
 *    reports exist; every other one is the same 404 as an unknown one.
 *  - A visitor never reads about a limit of the agency: allowance, daily cap
 *    and budget all end in "We will email your report" (D8). The only limits a
 *    visitor meets are the ones against abuse, per address and per email.
 *  - When a counter, the budget or the brand cannot be read, nothing starts
 *    and nothing is shown: 503, try again.
 *  - Emails, websites and questions are never logged.
 */

const crypto = require('node:crypto');
const AiCostLedger = require('../models/AiCostLedger');
const Organization = require('../models/Organization');
const VisibilityAudit = require('../models/VisibilityAudit');
const VisibilityAuditLead = require('../models/VisibilityAuditLead');
const VisibilityAuditPage = require('../models/VisibilityAuditPage');
const brandService = require('../services/brandService');
const domainService = require('../services/domainService');
const publicTools = require('../services/publicToolsService');
const reportEmailService = require('../services/reportEmailService');
const tierService = require('../services/tierService');
const brands = require('../services/visibilityAudit/brand');
const config = require('../services/visibilityAudit/config');
const { createAudit } = require('../services/visibilityAudit/createAudit');
const emails = require('../services/visibilityAudit/emails');
const events = require('../services/visibilityAudit/events');
const { readInput, readContact } = require('../services/visibilityAudit/input');
const pdf = require('../services/visibilityAudit/pdf');
const proofs = require('../services/visibilityAudit/proof');
const queue = require('../services/visibilityAudit/queue');
const view = require('../services/visibilityAudit/publicView');
const { senderKey } = require('./aiVisitsIngestController');

const LOG = '[visibility-audit]';
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
const TOKEN_RE = /^[0-9a-f]{64}$/;
/** Their links answer a neutral 404 (D11). `winding_down` still shows reports. */
const BLOCKED_LIFECYCLE = new Set(['suspending', 'suspended', 'restoring', 'purging']);
/** Prefix of our rows in the daily counters. */
const COUNTER = 'visibility-audit';
const TRACKS_PER_DAY = 10;
const RETRY_AFTER_S = 10;
const MAX_VALUE = 100000000;

const refuse = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const pageNotFound = () => refuse(404, 'PAGE_NOT_FOUND', 'This page is not available.');
const linkNotFound = () => refuse(404, 'LINK_NOT_FOUND', 'This link does not work.');

/** Run a handler and answer every error in the shape of AuditApiError. */
const handle = (name, fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (res.headersSent) return;
    const status = (err && err.status) || 0;
    // Texts written for a visitor: ours, and the fixed ones of pdf.js.
    if ((status >= 400 && status < 500 && err.code) || String(err && err.code).startsWith('pdf_')) {
      if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
      const body = { error: err.message, code: err.code };
      for (const key of ['field', 'retryAfter', 'brand', 'contactEmail', 'revokedBy']) if (err[key] !== undefined) body[key] = err[key];
      res.status(status).json(body);
      return;
    }
    // A validation error quotes what was typed.
    console.error(`${LOG} public ${name} failed:`, err && err.name === 'ValidationError' ? 'validation failed' : err && err.message);
    res.set('Retry-After', String(RETRY_AFTER_S));
    res.status(503).json({ error: 'Please try again in a moment.', code: 'TRY_AGAIN', retryAfter: RETRY_AFTER_S });
  }
};

const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

/** On an agency's domain only its own things exist (D11). Throws 503 when we cannot tell. */
async function onThisHost(req, orgId) {
  const tenant = await domainService.resolveTenantFromRequest(req, { strict: true });
  return !tenant || tenant.orgId === String(orgId);
}

const orgOf = (orgId) => Organization.findById(orgId).select('name lifecycleStatus').lean();

// ─── The page ───────────────────────────────────────────────────────────────

/** The live page behind the slug and its organization, or a neutral 404. */
async function loadPage(req) {
  const slug = String(req.params.slug || '').toLowerCase();
  if (!SLUG_RE.test(slug)) throw pageNotFound();
  const page = await VisibilityAuditPage.findOne({ slug, live: true }).select('-webhook -createdBy -updatedBy').lean();
  if (!page || !(await onThisHost(req, page.organizationId))) throw pageNotFound();
  const org = await orgOf(page.organizationId);
  // `winding_down` too: no new audits for an agency that is closing.
  if (!org || (org.lifecycleStatus && org.lifecycleStatus !== 'active')) throw pageNotFound();
  const plan = await tierService.getOrgTierConfig(page.organizationId);
  if (!config.planOf(plan).publicPage) throw pageNotFound();
  return { page, org, plan };
}

const getPage = handle('page', async (req, res) => {
  const { page, org } = await loadPage(req);
  const brand = await brands.publicBrandFor(org._id);
  res.json(view.toPublicPage({ page, org, brand, publicBrand: brands.publicBrand(brand) }));
});

const createChallenge = handle('challenge', async (req, res) => {
  const { page } = await loadPage(req);
  res.json(proofs.issueChallenge(page.slug));
});

/** Funnel counters. They must never cost a visitor anything, so problems are ignored. */
const trackPage = handle('track', async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase();
  const field = { view: 'funnel.views', step2: 'funnel.step2' }[bodyOf(req).step];
  if (!field || !SLUG_RE.test(slug)) throw refuse(400, 'VALIDATION', 'Unknown step.', { field: 'step' });
  try {
    if (await VisibilityAuditPage.exists({ slug, live: true })) {
      const { allowed } = await publicTools.consumeRateLimit(senderKey(req.ip), `${COUNTER}-${field}:${slug}`, TRACKS_PER_DAY);
      if (allowed) await VisibilityAuditPage.updateOne({ slug, live: true }, { $inc: { [field]: 1 } }, { timestamps: false });
    }
  } catch (err) {
    console.warn(`${LOG} funnel count failed:`, err.message);
  }
  res.json({ ok: true });
});

// ─── Start ──────────────────────────────────────────────────────────────────

/** Seconds to UTC midnight, when the daily counters start again. */
function untilTomorrow(now = new Date()) {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

/** Count this start against the visitor's daily limits. Answers how to take it back. */
async function takeStart({ ip, orgId, email }) {
  const { startsPerIpPerOrgPerDay, startsPerIpPerDay, startsPerEmailPerOrgPerDay } = config.PUBLIC_LIMITS;
  const person = crypto.createHash('sha256').update(`${orgId}|${email}`).digest('hex').slice(0, 32);
  const tooMany = 'You asked for several reports today. Please try again tomorrow.';
  const limits = [
    [ip, `${COUNTER}-start:${orgId}`, startsPerIpPerOrgPerDay, tooMany],
    [ip, `${COUNTER}-start`, startsPerIpPerDay, tooMany],
    [`person:${person}`, `${COUNTER}-start`, startsPerEmailPerOrgPerDay, 'We are making reports for this email already today. Check your inbox, or try again tomorrow.'],
  ];
  const taken = [];
  const giveBack = () => Promise.all(taken.map(([who, what]) => publicTools.refundRateLimit(who, what)));
  for (const [who, what, max, message] of limits) {
    const { allowed } = await publicTools.consumeRateLimit(who, what, max);
    if (!allowed) {
      await giveBack().catch(() => {});
      throw refuse(429, 'TOO_MANY_STARTS', message, { retryAfter: untilTomorrow() });
    }
    taken.push([who, what]);
  }
  return giveBack;
}

/**
 * What all audits cost today, from the cost ledger, and what the visitors'
 * audits that are still open will cost. Without the second part a burst passes
 * before the first of them has cost anything.
 */
async function budgetUsedUp() {
  const from = new Date();
  from.setUTCHours(0, 0, 0, 0);
  const [[row], open] = await Promise.all([
    AiCostLedger.aggregate([
      { $match: { action: config.LEDGER_ACTION, createdAt: { $gte: from } } },
      { $group: { _id: null, usd: { $sum: '$costUsd' } } },
    ]),
    VisibilityAudit.countDocuments({ status: { $in: ['queued', 'running'] }, priority: 0, follows: null }),
  ]);
  return ((row && row.usd) || 0) + open * config.EST_AUDIT_USD >= config.dailyBudgetUsd();
}

/**
 * The caps behind D8, asked by createAudit. Each kind of start has its own
 * counters per agency and for the platform: a report from answers we have
 * costs no audit, but it sends an email and a notice, so it is limited too.
 * A double click takes none of them.
 */
function gateFor(page, plan) {
  const giveBack = (...rows) => Promise.all(rows.map((r) => publicTools.refundRateLimit(...r)));
  const cap = config.dailyCapOf(page, plan);
  return async (what) => {
    const counter = what === 'run' ? COUNTER : `${COUNTER}-${what}`;
    const org = [`org:${page.organizationId}`, counter];
    const all = ['global', counter];
    if (what === 'run' && await budgetUsedUp()) return { reason: 'budget' };
    if (!(await publicTools.consumeRateLimit(...org, what === 'waiting' ? config.PUBLIC_LIMITS.waitingNoticesPerOrgPerDay : cap)).allowed) {
      await giveBack(org);
      return { reason: 'daily_cap' };
    }
    if (!(await publicTools.consumeRateLimit(...all, config.maxPublicRunsPerDay())).allowed) {
      await giveBack(org, all);
      return { reason: 'budget' };
    }
    return { reason: null, release: () => giveBack(org, all) };
  };
}

const startAudit = handle('start', async (req, res) => {
  const body = bodyOf(req);
  // A person cannot see this field.
  if (typeof body.company_url !== 'string' ? body.company_url : body.company_url.trim()) {
    throw refuse(400, 'FORM_REJECTED', 'We could not send the form. Please reload the page and try again.');
  }
  const { page, org, plan } = await loadPage(req);

  // The form first: a typing error must not cost the proof or a start.
  const { website, service, area, countryCode, question } = body;
  const input = { website, service, area, countryCode, question };
  const contact = {
    email: body.email, name: page.askName === false ? null : body.name, phone: page.askPhone === true ? body.phone : null,
  };
  readInput(input, { source: 'form' });
  const { email } = readContact(contact, { source: 'form' });

  const proof = await proofs.verifyProof(page.slug, body.proof);
  if (!proof.ok) throw refuse(400, proof.code, 'Please send the form again.');
  const address = senderKey(req.ip);
  const giveBack = await takeStart({ ip: address, orgId: org._id, email });

  const from = body.attribution && typeof body.attribution === 'object' ? body.attribution : {};
  let made;
  try {
    made = await createAudit({
      org,
      source: 'form',
      input,
      contact,
      consent: { marketing: body.marketingConsent === true, text: body.consentText, page: from.page },
      attribution: from,
      revealMode: page.revealMode,
      gate: gateFor(page, plan),
      // previousToken: this browser sent the form before and still has its link.
      sender: { address, token: TOKEN_RE.test(String(body.previousToken)) ? body.previousToken : null },
    });
  } catch (err) {
    await giveBack().catch(() => {});
    // The agency closed between the two reads.
    throw err.code === 'ORG_INACTIVE' ? pageNotFound() : err;
  }

  if (made.duplicate) await giveBack().catch(() => {});
  else {
    VisibilityAuditPage.updateOne({ _id: page._id }, { $inc: { 'funnel.submitted': 1 } }, { timestamps: false })
      .catch((err) => console.warn(`${LOG} funnel count failed:`, err.message));
  }
  if (made.statusToken) {
    res.status(202).json({ state: 'started', token: made.statusToken });
    return;
  }
  // The lead is saved: a brand that cannot be read must not turn that into an error.
  const brand = await brands.publicBrandFor(org._id).catch(() => null);
  res.status(202).json({ state: 'waiting', ...view.contactsOf(page, brand) });
});

// ─── Progress ───────────────────────────────────────────────────────────────

/** Named one by one: the answers and the result are large and are polled for. */
const WORK_FIELDS = 'status stage progress engines questions.id questions.text site.state attempts startedAt';
const RUN_FIELDS = `organizationId leadId source revealMode revokedAt reportTokenEnc input.service input.area finishedAt follows ${WORK_FIELDS}`;

/**
 * An audit that follows another one shows the progress of that one: the same
 * business and the same questions. Its own links and its own state at the end.
 */
async function withProgress(audit) {
  if (!audit.follows || audit.status !== 'queued') return audit;
  const other = await VisibilityAudit.findById(audit.follows).select(WORK_FIELDS).lean();
  if (!other) return audit;
  const open = other.status === 'queued' || other.status === 'running';
  // It has ended and the copy is on its way.
  return { ...audit, ...other, _id: audit._id, workId: other._id, ...(open ? {} : { status: 'running', stage: 'report' }) };
}

async function loadRun(req, fields) {
  const token = String(req.params.token || '');
  const audit = TOKEN_RE.test(token)
    ? await VisibilityAudit.findOne({ statusTokenHash: VisibilityAudit.hashToken(token) }).select(fields).lean() : null;
  if (!audit || !(await onThisHost(req, audit.organizationId))) throw linkNotFound();
  const org = await orgOf(audit.organizationId);
  if (!org || BLOCKED_LIFECYCLE.has(org.lifecycleStatus)) throw linkNotFound();
  return audit;
}

const getRun = handle('run', async (req, res) => {
  const audit = await withProgress(await loadRun(req, RUN_FIELDS));
  const done = audit.status === 'done';
  const ended = done || audit.status === 'failed';
  const email = done && audit.revealMode === 'email';
  const first = !done && audit.progress && audit.progress.first;
  const [brand, lead, extra, page] = await Promise.all([
    brands.publicBrandFor(audit.organizationId),
    VisibilityAuditLead.findById(audit.leadId).select('email').lean(),
    email ? VisibilityAudit.findById(audit._id).select('result edits input').lean()
      : first ? VisibilityAudit.findById(audit.workId || audit._id).select(`answers.${first}`).lean() : null,
    ended ? VisibilityAuditPage.findOne({ organizationId: audit.organizationId }).select('bookingUrl bookingLabel replyToEmail').lean() : null,
  ]);
  res.json(view.toRunStatus({
    audit: email && extra ? { ...audit, ...extra } : audit,
    firstAnswer: (first && extra && extra.answers && extra.answers[first]) || null,
    emailMasked: lead && lead.email ? reportEmailService.maskEmail(lead.email) : null,
    publicBrand: brands.publicBrand(brand),
    // In email mode the token stays here: the full report opens from the email only.
    reportToken: done && !email && !audit.revokedAt ? reportEmailService.openSecret(audit.reportTokenEnc) : null,
    contacts: ended ? view.contactsOf(page, brand) : null,
  }));
});

const saveRunValue = handle('value', async (req, res) => {
  const { customerValue, currency } = bodyOf(req);
  if (typeof customerValue !== 'number' || !Number.isFinite(customerValue) || customerValue <= 0 || customerValue > MAX_VALUE) {
    throw refuse(400, 'VALIDATION', 'Enter an amount above 0.', { field: 'customerValue' });
  }
  const code = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(code)) throw refuse(400, 'VALIDATION', 'Choose a currency.', { field: 'currency' });
  const audit = await loadRun(req, 'organizationId leadId');
  await VisibilityAuditLead.updateOne({ _id: audit.leadId }, { $set: { customerValue: Math.round(customerValue * 100) / 100, currency: code } });
  res.json({ ok: true });
});

// ─── The report ─────────────────────────────────────────────────────────────

const REPORT_FIELDS = '-answers -site -brand -questions -statusTokenHash -reportTokenEnc';

/** Everything around one report. Throws 404, or the branded 410 when it is off (D15). */
async function loadReport(req, fields = REPORT_FIELDS, { evenOff = false } = {}) {
  const token = String(req.params.token || '');
  const audit = TOKEN_RE.test(token)
    ? await VisibilityAudit.findOne({ reportTokenHash: VisibilityAudit.hashToken(token), status: 'done' }).select(fields).lean() : null;
  if (!audit || !(await onThisHost(req, audit.organizationId))) throw linkNotFound();
  const orgId = audit.organizationId;
  const org = await orgOf(orgId);
  if (!org || BLOCKED_LIFECYCLE.has(org.lifecycleStatus)) throw linkNotFound();
  if (evenOff) return { token, audit, org };
  const [page, brand] = await Promise.all([
    VisibilityAuditPage.findOne({ organizationId: orgId }).select('-webhook -funnel').lean(),
    brands.publicBrandFor(orgId),
  ]);
  const publicBrand = brands.publicBrand(brand);
  if (audit.revokedAt) {
    throw refuse(410, 'REPORT_OFF', 'This report is not available any more.', { brand: publicBrand, contactEmail: view.contactOf(page, brand), revokedBy: audit.revokedBy || null });
  }
  return { token, audit, org, page, brand, publicBrand };
}

const isOn = (v) => v === '1' || v === 'true';

const getReport = handle('report', async (req, res) => {
  const { audit, org, page, brand, publicBrand } = await loadReport(req);
  const [lead, pdfAvailable] = await Promise.all([
    VisibilityAuditLead.findById(audit.leadId).select('customerValue currency').lean(),
    pdf.pdfAvailable().catch(() => false),
  ]);
  // The agency looking at its own report, and our PDF printer, are no visit.
  if (lead && !isOn(req.query.agency) && !isOn(req.query.pdf)) events.onReportViewed(audit, lead);
  res.json(view.toPublicReport({ audit, lead, page, org, brand, publicBrand, pdfAvailable }));
});

const getReportMeta = handle('report meta', async (req, res) => {
  const { audit, page, org, brand } = await loadReport(req, 'organizationId revokedAt revokedBy result.business');
  // Shown by other sites, so it has to be a full https address.
  const icon = brand.faviconUrl ? brandService.absoluteBrandUrl(brand.faviconUrl, (await brands.linksFor(audit.organizationId)).base) : '';
  res.json(view.toMeta({ audit, page, org, brand, faviconUrl: brandService.isAbsoluteHttpsUrl(icon) ? icon : '' }));
});

const getReportAnswers = handle('report answers', async (req, res) => {
  const { audit } = await loadReport(req, 'organizationId revokedAt revokedBy input edits answers result.questions result.spansByKey');
  res.json({ answers: view.toAnswers(audit) });
});

const getReportPdf = handle('report PDF', async (req, res) => {
  const { audit, token } = await loadReport(req, 'organizationId status revokedAt revokedBy input.host reportTokenEnc');
  const { buffer, filename } = await pdf.renderAuditPdf({ audit, rawToken: token, isPublic: true });
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buffer);
});

const REPORT_EVENTS = { booking_clicked: 'onBookingClicked', answers_opened: 'onAnswersOpened' };

const reportEvent = handle('report event', async (req, res) => {
  const { event } = bodyOf(req);
  if (!Object.hasOwn(REPORT_EVENTS, String(event))) throw refuse(400, 'VALIDATION', 'Unknown event.', { field: 'event' });
  const { audit } = await loadReport(req);
  const lead = await VisibilityAuditLead.findById(audit.leadId).lean();
  if (lead) events[REPORT_EVENTS[event]](audit, lead);
  res.json({ ok: true });
});

/**
 * "Remove this report" (D13), on reports the business did not ask for. The
 * host is blocked first: when the second write fails, a second click repeats
 * both, and a blocked host with a working link is better than the reverse.
 */
const removeReport = handle('report remove', async (req, res) => {
  const { audit } = await loadReport(req, 'organizationId leadId source input.host revokedAt revokedBy', { evenOff: true });
  if (audit.source !== 'agency') throw refuse(403, 'NOT_OUTBOUND', 'Please contact the sender to remove this report.');
  if (audit.revokedBy !== 'prospect') {
    const mine = { organizationId: audit.organizationId, source: 'agency' };
    const { host } = audit.input;
    await VisibilityAuditLead.updateMany({ ...mine, $or: [{ host }, { _id: audit.leadId }] }, { $set: { doNotContact: true } });
    await VisibilityAudit.updateMany(
      { ...mine, 'input.host': host, revokedBy: { $ne: 'prospect' } },
      { $set: { revokedAt: new Date(), revokedBy: 'prospect' } },
    );
    // One that waits in the queue must not run, and costs nothing. The start of a run checks it too.
    await queue.cancelQueued({ ...mine, 'input.host': host }, 'REMOVED');
    const lead = await VisibilityAuditLead.findById(audit.leadId).lean();
    if (lead) events.onRemoved(audit, lead);
  }
  res.json({ ok: true });
});

// ─── Stop the emails ────────────────────────────────────────────────────────

/** This page works in every state of the agency, also when its brand cannot be read. */
async function stopBrand(orgId) {
  try {
    return brands.publicBrand(await brands.publicBrandFor(orgId));
  } catch {
    const org = await orgOf(orgId).catch(() => null);
    return { name: (org && org.name) || 'this sender', logoUrl: '', faviconUrl: '', primaryColor: '#334155', poweredBy: null, isCustom: true };
  }
}

const getStop = handle('stop page', async (req, res) => {
  const info = await emails.stopInfo(String(req.params.token || ''));
  if (!info) throw linkNotFound();
  res.json({ brand: await stopBrand(info.organizationId), emailMasked: info.emailMasked, stopped: info.stopped });
});

const postStop = handle('stop', async (req, res) => {
  if (!(await emails.stop(String(req.params.token || '')))) throw linkNotFound();
  res.json({ ok: true });
});

module.exports = {
  getPage,
  createChallenge,
  trackPage,
  startAudit,
  getRun,
  saveRunValue,
  getReport,
  getReportMeta,
  getReportAnswers,
  getReportPdf,
  reportEvent,
  removeReport,
  getStop,
  postStop,
};
