'use strict';

/**
 * AI Audits: one audit from start to report (aud/SPEC.md section 5).
 *
 *   site -> questions -> ask -> read -> report -> done
 *
 * Every stage saves what it made and is skipped when that is there already, so
 * a crash or a deploy goes on where it stopped and only the calls in flight
 * are paid twice. queue.js claims the row and gives us `job`, whose writes are
 * fenced on the claim: when the audit was taken over, the next write throws
 * RUN_LOST and this run writes nothing more.
 *
 * Progress (audit.progress) only goes up, also over a restart:
 *   { done, total, engines: { [id]: { asked, done } }, first, stageAt, askFrom }
 *   first    the key of the first real answer, shown while the rest runs
 *   stageAt  when the stage began in THIS attempt, askFrom = done at that time
 *            (publicView.secondsLeft counts with both)
 *
 * When the answers are enough for a report but not for a score, and some calls
 * failed, the audit goes back once (NO_SCORE) and only the failed cells are
 * asked again. Still no score: the report is delivered and costs nothing
 * (allowance.settle).
 *
 * A question whose answers are all in is read while others are still asked,
 * but only once a score is certain. What was read is saved in the stage
 * "read" as always, so after a crash these few readings are paid twice too.
 *
 * Throws coded errors for queue.js. Never logs an answer, a website or an email.
 */

const mongoose = require('mongoose');
const AiCostLedger = require('../../models/AiCostLedger');
const VisibilityAuditLead = require('../../models/VisibilityAuditLead');
const allowance = require('./allowance');
const askService = require('./ask');
const config = require('./config');
const events = require('./events');
const leadState = require('./leadState');
const questionService = require('./questions');
const resultService = require('./result');
const siteReadiness = require('./siteReadiness');

const LOG = '[visibility-audit]';
const SECOND = 1000;
const STAGES = ['queued', 'site', 'questions', 'ask', 'read', 'report', 'done'];
/** Kept free of the 10 minute run limit for reading the answers and the report. */
const AFTER_ASK_MS = 150 * SECOND;
const READ_BUDGET_MS = 100 * SECOND;
/** An audit that was started before asks no more once it has cost this much (D6). */
const SPEND_STOP_USD = 0.3;

const defaults = {
  checkReadiness: (p) => siteReadiness.checkReadiness(p),
  researchProspect: (p) => questionService.researchProspect(p),
  askAll: (p) => askService.askAll(p),
  analyzeOne: (p) => resultService.analyzeOne(p),
  analyzeAll: (p) => resultService.analyzeAll(p),
  buildResult: (p) => resultService.buildResult(p),
  onDone: (audit) => events.onDone(audit),
  settle: (id) => allowance.settle(id),
};
let deps = { ...defaults };

const codedError = (code, message) => Object.assign(new Error(message || code), { code });
const isAnswer = (a) => Boolean(a && a.status === 'ok');

/** The language the prospect's website is asked for in ("de"), or undefined. */
function siteLanguage(countryCode) {
  const market = askService.marketFor(countryCode);
  return (market && market.languageCode) || undefined;
}

/** Cells that count in progress: every one that has an outcome, a failed one too. */
function countsOf(cells, settled) {
  const engines = {};
  let done = 0;
  for (const cell of cells) {
    const row = engines[cell.engine] || { asked: 0, done: 0 };
    row.asked += 1;
    if (settled.has(cell.key)) {
      row.done += 1;
      done += 1;
    }
    engines[cell.engine] = row;
  }
  return { done, total: cells.length, engines };
}

async function spentUsd(runId) {
  const [row] = await AiCostLedger.aggregate([{ $match: { runId } }, { $group: { _id: null, usd: { $sum: '$costUsd' } } }]);
  return (row && row.usd) || 0;
}

/** Enough real answers for a report, and for a score? The same numbers buildResult asks for. */
function enoughAnswers(cells, answers) {
  const good = cells.filter((c) => isAnswer(answers[c.key]));
  const engines = new Set(good.map((c) => c.engine)).size;
  return {
    report: good.length >= config.MIN_REPORT_MEASURED && engines >= config.MIN_REPORT_ENGINES,
    score: good.length >= config.MIN_MEASURED && engines >= config.MIN_ENGINES,
  };
}

/** The answers that nobody has read yet. */
const unreadOf = (cells, answers) => Object.fromEntries(cells.map((c) => [c.key, answers[c.key]])
  .filter(([, a]) => isAnswer(a) && !(a.analysis && !a.analysis.degraded)));

/**
 * Reads questions as they come, a few at once and each of them once.
 * @param {(question: object) => Promise<object>} read a failed one is left to analyzeAll
 */
function questionReader(read, isStopped) {
  const found = {};
  const seen = new Set();
  const waiting = [];
  const running = new Set();
  const next = () => {
    while (waiting.length && running.size < resultService.ANALYZER_CALLS && !isStopped()) {
      const question = waiting.shift();
      const work = Promise.resolve().then(() => read(question))
        .then((analyses) => { Object.assign(found, analyses); }, () => {})
        .then(() => { running.delete(work); next(); });
      running.add(work);
    }
  };
  return {
    add(question) {
      if (seen.has(question.id)) return;
      seen.add(question.id);
      waiting.push(question);
      next();
    },
    async all() {
      while (running.size) await Promise.all(running);
      return found;
    },
  };
}

/** What another audit of the same business takes over from a finished one (D9): its answers and its report, never what the agency wrote. */
function copyOf(from) {
  const { questions, engines, brand, site, answers, result, progress, startedAt, tier } = from;
  return {
    questions, engines, brand, site, answers: answers || {}, result, progress, startedAt, tier: tier || null,
    status: 'done',
    stage: 'done',
    active: false,
    finishedAt: new Date(),
  };
}

/**
 * @param {object} audit the claimed row (lean, with its answers)
 * @param {object} job
 * @param {(update: object) => Promise<void>} job.write fenced update; throws RUN_LOST
 * @param {() => boolean} job.isStopped the claim is gone or the time is over
 * @param {number} job.endsAt ms, the end of this run
 * @param {(startedAt: Date) => boolean} [job.mayAskAgain] this audit has a second try left
 * @returns {Promise<object>} the finished audit
 */
async function run(audit, job) {
  const { input } = audit;
  const ctx = {
    organizationId: audit.organizationId,
    workspaceId: null,
    userId: audit.userId || null,
    tier: audit.tier || null,
    ledgerAction: config.LEDGER_ACTION,
    runId: String(audit._id),
  };
  let { stage } = audit;
  /** The stage only goes forward: an attempt that starts over does not take the visitor back. */
  const enter = (next, set = {}, max) => {
    if (STAGES.indexOf(next) > STAGES.indexOf(stage)) stage = next;
    return job.write({ $set: { stage, 'progress.stageAt': new Date(), ...set }, ...(max ? { $max: max } : {}) });
  };

  // ── Start ──
  // The engines are chosen once: a key that changes between two attempts must
  // not change what the report is made of.
  const engines = audit.engines && audit.engines.length ? audit.engines : config.availableEngines().map((e) => e.id);
  const startedAt = audit.startedAt || new Date();
  // A path under `progress` cannot be set while it is null.
  if (!audit.progress) await job.write({ $set: { progress: { done: 0, total: 0, engines: {}, first: null, stageAt: null, askFrom: 0 } } });
  await enter('site', { engines, startedAt });
  events.pushEvent(audit.leadId, 'started', { auditId: audit._id, userId: audit.userId || null, once: 'audit' })
    .catch((err) => console.error(`${LOG} timeline write failed:`, err.message));

  // ── The website ──
  let { site } = audit;
  if (!site) {
    site = await deps.checkReadiness({
      host: input.host, service: input.service, area: input.area || '', languageCode: siteLanguage(input.countryCode),
    });
    await enter('questions', { site });
  }

  // ── The questions ──
  let { brand } = audit;
  let questions = audit.questions || [];
  if (!questions.length) {
    const found = await deps.researchProspect({
      host: input.host, service: input.service, area: input.area, countryCode: input.countryCode, site,
      customQuestions: input.customQuestions || [], businessName: input.businessName, count: config.QUESTION_COUNT, ctx,
    });
    brand = found.brand;
    questions = found.questions.map(({ id, text, intent }) => ({ id, text, intent, promptId: new mongoose.Types.ObjectId() }));
    await job.write({ $set: { brand, questions } });
  }

  // ── The answers ──
  const cells = askService.planCells({ questions, engines });
  const answers = { ...(audit.answers || {}) };
  const settled = new Set(cells.filter((c) => answers[c.key]).map((c) => c.key));
  const start = countsOf(cells, settled);
  let first = (audit.progress && audit.progress.first) || (cells.find((c) => isAnswer(answers[c.key])) || {}).key || null;
  const asked = {};
  const doneMax = { 'progress.done': start.done };
  for (const [id, row] of Object.entries(start.engines)) {
    asked[`progress.engines.${id}.asked`] = row.asked;
    doneMax[`progress.engines.${id}.done`] = row.done;
  }
  await enter('ask', { ...asked, 'progress.total': start.total, 'progress.first': first, 'progress.askFrom': start.done }, doneMax);

  const isOpen = (c) => !answers[c.key] || answers[c.key].status === 'error';
  const about = { brand, input, site, ctx };
  const reader = questionReader((question) => deps.analyzeOne({
    question, answers: unreadOf(cells.filter((c) => c.questionId === question.id), answers), ...about,
  }), job.isStopped);
  const readWhatIsComplete = () => {
    // With a score for certain there is a report and no second try: no reading is paid for nothing.
    if (!enoughAnswers(cells, answers).score) return;
    for (const q of questions) if (!cells.some((c) => c.questionId === q.id && isOpen(c))) reader.add(q);
  };

  const open = cells.filter(isOpen);
  // Not by the number of tries: a deploy gives the try back, not the money.
  const spent = audit.startedAt && open.length ? await spentUsd(ctx.runId) : 0;
  if (spent >= SPEND_STOP_USD) {
    console.warn(`${LOG} audit ${audit._id} cost $${spent.toFixed(2)} already: no more answers are asked`);
  } else if (open.length) {
    const unsaved = new Map();
    const saves = [];
    const save = async (key, value) => {
      answers[key] = value;
      settled.add(key);
      const now = countsOf(cells, settled);
      const set = { [`answers.${key}`]: value };
      if (!first && isAnswer(value)) {
        first = key;
        set['progress.first'] = key;
      }
      const cell = cells.find((c) => c.key === key);
      try {
        // $max: two answers that land together may be written in either order.
        await job.write({
          $set: set,
          $max: { 'progress.done': now.done, [`progress.engines.${cell.engine}.done`]: now.engines[cell.engine].done },
        });
      } catch (err) {
        if (err.code === 'RUN_LOST') throw err;
        unsaved.set(key, value); // paid for: saved again with the next stage
      }
      readWhatIsComplete();
    };
    await deps.askAll({
      questions,
      engines,
      market: askService.marketFor(input.countryCode),
      saved: answers,
      ctx,
      host: input.host,
      deadlineAt: Math.min(Date.now() + config.askBudgetMs(), job.endsAt - AFTER_ASK_MS),
      isStopped: job.isStopped,
      onAnswer: (key, value) => {
        const p = save(key, value);
        saves.push(p.catch(() => {}));
        return p;
      },
    });
    await Promise.all(saves);
    if (unsaved.size) await job.write({ $set: Object.fromEntries([...unsaved].map(([key, value]) => [`answers.${key}`, value])) });
  }
  // Before the paid reading: a report that cannot be made is not worth it.
  const enough = enoughAnswers(cells, answers);
  if (!enough.report) {
    throw Object.assign(codedError('TOO_FEW_ANSWERS'), { final: spent >= SPEND_STOP_USD });
  }
  if (!enough.score && spent < SPEND_STOP_USD && job.mayAskAgain && job.mayAskAgain(startedAt)
    && cells.some((c) => !answers[c.key] || answers[c.key].status === 'error')) {
    throw codedError('NO_SCORE');
  }

  // ── Who is in them ──
  await enter('read');
  const unread = unreadOf(cells, answers);
  if (Object.keys(unread).length) {
    const deadlineAt = Math.min(Date.now() + READ_BUDGET_MS, job.endsAt - 10 * SECOND);
    questions.forEach((q) => reader.add(q));
    const early = await reader.all();
    const analyses = await deps.analyzeAll({ questions, answers: unread, early, ...about, deadlineAt });
    const set = {};
    for (const [key, analysis] of Object.entries(analyses)) {
      answers[key] = { ...answers[key], analysis };
      set[`answers.${key}.analysis`] = analysis;
    }
    if (Object.keys(set).length) await job.write({ $set: set });
  }

  // ── The report ──
  await enter('report');
  const lead = await VisibilityAuditLead.findById(audit.leadId).select('host businessName').lean();
  const result = deps.buildResult({
    audit: { ...audit, engines, startedAt, questions, answers, brand, site }, lead, answers, site, brand,
  });
  const finished = {
    status: 'done', stage: 'done', active: false, result, finishedAt: new Date(), runToken: null, heartbeatAt: null, error: { code: null, message: null },
  };
  await job.write({ $set: finished });
  const doneAudit = { ...audit, engines, startedAt, questions, answers, brand, site, ...finished };
  await afterDone(doneAudit);
  return doneAudit;
}

/**
 * What follows a delivered report. Each step has its own safety net
 * (allowance.reconcile, leadState.repair, events.sweep), so one that fails
 * does not stop the others and never turns a report into a failure.
 */
async function afterDone(audit) {
  try { await deps.settle(audit._id); } catch (err) { console.error(`${LOG} could not settle audit ${audit._id}:`, err.message); }
  try { await leadState.done(audit); } catch (err) { console.error(`${LOG} could not update the lead of audit ${audit._id}:`, err.message); }
  deps.onDone(audit);
}

module.exports = {
  run,
  afterDone,
  copyOf,
  STAGES,
  SPEND_STOP_USD,
  __test: {
    setDeps: (d) => { deps = { ...deps, ...d }; },
    resetDeps: () => { deps = { ...defaults }; },
    getDeps: () => deps,
  },
};
