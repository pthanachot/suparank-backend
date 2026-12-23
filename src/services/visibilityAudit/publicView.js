'use strict';

/**
 * AI Audits: what a prospect's browser gets (aud/SPEC.md sections 3 and 4,
 * shapes in FE/lib/visibilityAudit/types.ts). Pure, no I/O.
 *
 * Every shape is built field by field, never by copying a row and removing
 * what is secret: a field added to a model later stays on the server.
 *
 * Rivals the agency hid (audit.edits.hiddenRivals) are left out of every list,
 * highlight, open question, fix text and link preview, and so are sources that
 * belong to them. Nothing is counted again, and the text of an answer is never
 * changed: it is the receipt.
 */

const config = require('./config');
const names = require('./names');
const { marketOf } = require('./questions');
const { questionFix, labelOf } = require('./result');

const MAX_RIVALS = 8;
const LABELS = Object.fromEntries(config.ENGINES.map((e) => [e.id, e.label]));
const DEFAULT_BOOKING_LABEL = 'Book a call';

const pick = (from, keys) => Object.fromEntries(keys.map((k) => [k, from && from[k] !== undefined ? from[k] : null]));
const list = (v) => (Array.isArray(v) ? v : []);
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const iso = (v) => (v ? new Date(v).toISOString() : null);

function httpsUrl(v) {
  try { return new URL(v).protocol === 'https:' ? v : null; } catch { return null; }
}

// ─── Hidden rivals ──────────────────────────────────────────────────────────

/** Names are compared as in facts.js, so an email and the report agree. */
const hiddenKey = (name) => String(name || '').trim().toLowerCase();

/** Questions about what the agency hid on this audit. */
function hiding(audit) {
  const hidden = list(audit.edits && audit.edits.hiddenRivals);
  const keys = new Set(hidden.map(hiddenKey).filter(Boolean));
  const input = audit.input || {};
  const lex = keys.size ? names.makeLexicon({ service: input.service, area: input.area, countryName: marketOf(input.countryCode).countryName }) : null;
  const parsed = keys.size ? hidden.map((n) => names.parseName(n, lex)).filter(Boolean) : [];

  const inWords = (s) => {
    const ti = names.indexText(String(s || ''));
    return parsed.some((p) => names.findName(ti, p, lex, { listed: true }).length > 0);
  };
  const inAddress = (url) => {
    let path = String(url || '');
    try { path = decodeURIComponent(new URL(path).pathname); } catch { /* read as it is */ }
    const letters = names.indexText(path.replace(/[-_+/.]+/g, ' ')).words.map((w) => w.f).join('');
    return parsed.some((p) => p.squash.length >= 5 && letters.includes(p.squash));
  };
  const site = (host) => parsed.some((p) => names.labelMatches(names.labelOf(host), p, lex));
  return {
    any: keys.size > 0,
    is: (name) => keys.has(hiddenKey(name)),
    inWords: (s) => keys.size > 0 && inWords(s),
    /** A site or page that belongs to a hidden rival, or names it. */
    source: ({ host, url, title }) => keys.size > 0
      && Boolean((host && site(host)) || (url && inAddress(url)) || (title && inWords(title))),
    count: (all) => list(all).filter((r) => r && keys.has(hiddenKey(r.name))).length,
  };
}

/** A result from before `openQuestions` was counted has the questions themselves. */
const openCount = (r, result) => (Number.isFinite(r.openQuestions) ? r.openQuestions
  : list(result.openQuestions).filter((q) => list(q.rivals).includes(r.name)).length);
const rivalRow = (r, result) => ({ ...pick(r, ['name', 'named', 'percent', 'ahead']), openQuestions: openCount(r, result) });

/** The rivals the report shows: the next one moves up when one is hidden. */
function visibleRivals(audit, h = hiding(audit)) {
  const result = audit.result || {};
  const all = Array.isArray(result.rivalsAll) ? result.rivalsAll.filter((r) => r.listed !== false) : list(result.rivals);
  return all.filter((r) => r && !h.is(r.name)).slice(0, MAX_RIVALS).map((r) => rivalRow(r, result));
}

// ─── Parts of a report ──────────────────────────────────────────────────────

const scoreView = (score) => pick(score, ['value', 'level', 'named', 'measured']);

function spansView(spans, h) {
  return list(spans).filter((s) => s.kind === 'you' || !h.is(s.name)).map((s) => pick(s, ['start', 'end', 'kind', 'name']));
}

const sourceLinks = (sources, h) => list(sources).filter((s) => !h.source(s)).map((s) => pick(s, ['url', 'host', 'title']));

function answerView(a, h) {
  if (!a) return null;
  return {
    ...pick(a, ['questionId', 'question', 'engine', 'engineLabel', 'status']),
    text: a.text || '',
    spans: spansView(a.spans, h),
    sources: sourceLinks(a.sources, h),
    askedAt: iso(a.askedAt),
  };
}

function sourcesView(sources, h) {
  return list(sources).filter((s) => s.kind !== 'own' && !h.source({ host: s.host })).map((s) => ({
    ...pick(s, ['host', 'answers', 'kind', 'you']),
    pages: list(s.pages).filter((p) => !h.source(p)).map((p) => pick(p, ['url', 'title'])),
  }));
}

/** Older results have the prospect's own site as a row of the sources. */
function ownSiteView(result) {
  const own = result.ownSite === undefined ? list(result.sources).find((s) => s.kind === 'own') : result.ownSite;
  return own && own.answers > 0 ? { host: own.host, answers: own.answers } : null;
}

function readinessView(r) {
  return {
    ...pick(r, ['state', 'stateText', 'passed', 'counted', 'unknown']),
    checks: list(r && r.checks).map((c) => pick(c, ['id', 'group', 'status', 'title', 'detail', 'fix', 'code'])),
  };
}

/** Each fix with the agency's own line, and without a hidden name in its text. */
function fixesView(result, { area, services }, h) {
  const questions = list(result.openQuestions);
  return list(result.fixes).map((fix) => {
    const f = pick(fix, ['id', 'area', 'title', 'saw', 'action', 'code']);
    // One fix can hold two questions.
    const ids = list(fix.questionIds).length ? fix.questionIds : [String(f.id).replace(/^open_/, '')];
    const asked = questions.filter((x) => ids.includes(x.id));
    if (asked.some((q) => list(q.rivals).slice(0, 3).some(h.is))) {
      f.saw = questionFix(asked.map((q) => ({ id: q.id, text: q.text, rivals: list(q.rivals).filter((n) => !h.is(n)) })), area).saw;
    }
    return { ...f, help: text(services && services[f.area]) };
  }).filter((f) => !h.inWords(f.saw));
}

// ─── The report ─────────────────────────────────────────────────────────────

/**
 * The agency's address for questions, legal name and privacy link. The address
 * is public: one that somebody saved in the settings, else the brand's, never
 * the login of a user.
 */
const contactOf = (page, brand) => text(page && page.replyToEmail) || text(brand && brand.contactEmail);
const legalNameOf = (page, org, brand) => text(page && page.legalName) || text(org && org.name) || brand.name;
/** BookingLink, or null. */
function bookingOf(page) {
  const url = httpsUrl(page && page.bookingUrl);
  return url ? { url, label: text(page.bookingLabel) || DEFAULT_BOOKING_LABEL } : null;
}
/** What a screen without a report offers instead: { booking, contactEmail }. */
const contactsOf = (page, brand) => ({ booking: bookingOf(page), contactEmail: contactOf(page, brand) });
const privacyOf = (page, brand) => httpsUrl(page && page.privacyUrl) || text(brand && brand.privacyUrl);

/**
 * PublicReport.
 * @param {object} p
 * @param {object} p.audit a done audit with its result
 * @param {object} p.brand brand.publicBrandFor(orgId); `publicBrand` its public part
 */
function toPublicReport({ audit, lead, page, org, brand, publicBrand, pdfAvailable }) {
  const h = hiding(audit);
  const r = audit.result;
  const edits = audit.edits || {};
  const business = pick(r.business, ['name', 'host', 'service', 'area', 'country']);
  const offer = (page && page.offer) || {};
  return {
    v: 1,
    source: audit.source,
    brand: publicBrand,
    legalName: legalNameOf(page, org, brand),
    privacyUrl: privacyOf(page, brand),
    business,
    checkedAt: r.checkedAt || iso(audit.finishedAt),
    headline: r.headline,
    score: scoreView(r.score),
    engines: list(r.engines).map((e) => pick(e, ['id', 'label', 'asked', 'measured', 'named', 'noAnswer', 'failed', 'from'])),
    questions: list(r.questions).map((q) => ({ id: q.id, text: q.text, answers: list(q.answers).map((a) => pick(a, ['engine', 'status'])) })),
    proof: answerView(r.proof, h),
    rivals: visibleRivals(audit, h),
    businessesNamed: Math.max(0, (r.businessesNamed || 0) - h.count(r.rivalsAll)),
    sources: sourcesView(r.sources, h),
    ownSite: ownSiteView(r),
    readiness: readinessView(r.readiness),
    fixes: fixesView(r, { area: business.area, services: page && page.services }, h),
    openQuestions: list(r.openQuestions)
      .map((q) => ({ id: q.id, text: q.text, rivals: list(q.rivals).filter((n) => !h.is(n)), more: Math.max(0, Number(q.more) || 0) }))
      .filter((q) => q.rivals.length > 0),
    note: text(edits.note),
    videoUrl: httpsUrl(edits.videoUrl),
    customerValue: (lead && lead.customerValue) || null,
    currency: (lead && lead.currency) || null,
    booking: bookingOf(page),
    contactEmail: contactOf(page, brand),
    offer: text(offer.title) ? { title: text(offer.title), body: text(offer.body), price: text(offer.price) } : null,
    pdfAvailable: pdfAvailable === true,
  };
}

/**
 * AnswerDetail[]: every answer of the audit, question by question. Empty when
 * the raw answers are gone (they are kept for 12 months, D14).
 */
function toAnswers(audit) {
  const saved = audit.answers;
  if (!saved || !audit.result) return [];
  const h = hiding(audit);
  const { questions, spansByKey } = audit.result;
  return list(questions).flatMap((q) => list(q.answers).map(({ engine, status }) => {
    const key = `${q.id}_${engine}`;
    const a = saved[key] || {};
    return answerView({
      questionId: q.id,
      question: q.text,
      engine,
      engineLabel: LABELS[engine] ? labelOf(engine, a.from) : engine,
      status,
      text: a.text,
      spans: spansByKey && spansByKey[key],
      sources: list(a.citations).map(({ url, title }) => ({ url, host: names.bareHost(url), title: title || null })),
      askedAt: a.askedAt,
    }, h);
  }));
}

/** The link preview. Never a result: the link can be posted anywhere. */
function toMeta({ audit, page, org, brand, faviconUrl }) {
  return {
    title: `AI visibility report for ${audit.result.business.name}`,
    // On the platform's brand the agency is named too, as on the report.
    description: `Prepared by ${brand.isCustom ? brand.name : legalNameOf(page, org, brand)}.`,
    brandName: brand.name,
    faviconUrl: faviconUrl || '',
    primaryColor: brand.primaryColor,
  };
}

// ─── The form page ──────────────────────────────────────────────────────────

/** The engines a new audit asks. All of them while audits are paused: a request waits, it is not refused. */
function plannedEngines() {
  const answering = config.availableEngines();
  return answering.length ? answering : config.ENGINES;
}

/** PublicAuditPage. */
function toPublicPage({ page, org, brand, publicBrand }) {
  return {
    slug: page.slug,
    brand: publicBrand,
    headline: text(page.headline),
    subheadline: text(page.subheadline),
    buttonText: text(page.buttonText),
    askPhone: page.askPhone === true,
    askName: page.askName !== false,
    defaultService: text(page.defaultService),
    defaultArea: text(page.defaultArea),
    defaultCountryCode: page.defaultCountryCode || 'US',
    revealMode: page.revealMode === 'email' ? 'email' : 'page',
    legalName: legalNameOf(page, org, brand),
    privacyUrl: privacyOf(page, brand) || '',
    engines: plannedEngines().map((e) => ({ id: e.id, label: e.label })),
    questionCount: config.QUESTION_COUNT,
    minutes: config.PROMISED_MINUTES,
  };
}

// ─── Progress ───────────────────────────────────────────────────────────────

/** Usual seconds of each stage; `ask` until there is a pace to go by. */
const USUAL_S = { site: 12, questions: 20, ask: 75, read: 30, report: 3 };
const ORDER = ['site', 'questions', 'ask', 'read', 'report'];
const MIN_PACE_ANSWERS = 3;

/**
 * Whole seconds to the end, from the clock of this stage and the pace of the
 * answers so far. null when we do not know: waiting for a place, or a second
 * try behind a stage the visitor has seen already.
 */
function secondsLeft(audit, now = Date.now()) {
  if (audit.status === 'done') return 0;
  if (audit.status !== 'running') return null;
  const stage = ORDER.includes(audit.stage) ? audit.stage : 'site';
  const p = audit.progress || {};
  if (audit.attempts > 1 && ORDER.indexOf(stage) > ORDER.indexOf('ask')) return null;
  const elapsed = p.stageAt ? Math.max(0, (now - new Date(p.stageAt).getTime()) / 1000) : 0;
  let here = Math.max(3, USUAL_S[stage] - elapsed);
  if (stage === 'ask') {
    const open = Math.max(0, (p.total || 0) - (p.done || 0));
    const came = (p.done || 0) - (p.askFrom || 0);
    if (!open) here = 0;
    else if (came >= MIN_PACE_ANSWERS) here = Math.max(5, (elapsed / came) * open);
    else here = Math.max(15, here);
    here = Math.min(here, config.askBudgetMs() / 1000);
  }
  const after = ORDER.slice(ORDER.indexOf(stage) + 1).reduce((s, x) => s + USUAL_S[x], 0);
  return Math.round(here + after);
}

/** Asked and done per engine, from the plan until the questions are there. */
function engineProgress(audit) {
  const ids = list(audit.engines).length ? audit.engines : plannedEngines().map((e) => e.id);
  const saved = (audit.progress && audit.progress.engines) || {};
  return config.ENGINES.filter((e) => ids.includes(e.id)).map((e) => {
    const asked = (saved[e.id] && saved[e.id].asked) || e.questions;
    return { id: e.id, label: e.label, asked, done: Math.min(asked, (saved[e.id] && saved[e.id].done) || 0) };
  });
}

/** The first answer, while the visitor waits for the rest. */
function firstAnswerView(audit, answer) {
  const key = audit.progress && audit.progress.first;
  if (!answer || !key) return null;
  const at = key.indexOf('_'); // "q1_ai_overview": question ids have no "_"
  const question = list(audit.questions).find((q) => q.id === key.slice(0, at));
  const engine = key.slice(at + 1);
  if (!question || !LABELS[engine] || !answer.text) return null;
  return { engine, engineLabel: labelOf(engine, answer.from), question: question.text, text: answer.text };
}

/**
 * RunStatus.
 * @param {object} p
 * @param {object} p.audit the light row; with `result` and `edits` only for the emailed preview
 * @param {object} [p.firstAnswer] answers[progress.first]
 * @param {string|null} [p.reportToken] the opened report token; only used in 'page' mode
 * @param {{ booking, contactEmail }} [p.contacts] contactsOf(page, brand); shown when the audit has ended
 */
function toRunStatus({ audit, firstAnswer = null, emailMasked = null, publicBrand, reportToken = null, contacts = null, now = Date.now() }) {
  const done = audit.status === 'done';
  const reach = (done || audit.status === 'failed') && contacts ? contacts : { booking: null, contactEmail: null };
  const engines = engineProgress(audit);
  const total = (audit.progress && audit.progress.total) || engines.reduce((n, e) => n + e.asked, 0);
  const count = done ? total : Math.min(total, (audit.progress && audit.progress.done) || 0);
  const open = done && !audit.revokedAt;
  const h = open && audit.revealMode === 'email' && audit.result ? hiding(audit) : null;
  return {
    // An audit that goes back in the queue for a second try was running for the visitor.
    state: audit.status === 'queued' && audit.startedAt ? 'running' : audit.status,
    stage: audit.stage,
    siteRead: Boolean(audit.site && audit.site.state === 'ok'),
    engines,
    done: count,
    total,
    secondsLeft: secondsLeft(audit, now),
    brand: publicBrand,
    service: audit.input.service,
    area: audit.input.area || null,
    firstAnswer: done ? null : firstAnswerView(audit, firstAnswer),
    emailMasked,
    reportPath: open && audit.revealMode !== 'email' && reportToken ? `/audit/r/${reportToken}` : null,
    preview: h ? {
      score: scoreView(audit.result.score),
      headline: audit.result.headline,
      topRival: visibleRivals(audit, h)[0] || null,
      proof: answerView(audit.result.proof, h),
    } : null,
    booking: reach.booking,
    contactEmail: reach.contactEmail,
  };
}

module.exports = {
  toRunStatus, toPublicReport, toAnswers, toPublicPage, toMeta, visibleRivals, hiddenKey, secondsLeft, contactOf, contactsOf,
};
