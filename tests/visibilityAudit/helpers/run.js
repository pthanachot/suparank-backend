'use strict';

/**
 * AI Audits run world: agencies on the shipped plans, a fake mailbox, and the
 * real queue, pipeline, ask, analyzer glue and report with fake vendors. Every
 * vendor call is counted, so a test can say what a restart paid for again.
 *
 * Require this file before anything that loads utils/emailService.
 */
process.env.CREDIT_RETRY_BACKOFF_MS = '0';

const comms = require('./comms');
const world = require('./world');
const db = require('../../aiTracker/helpers/db');
const OrgModels = [
  require('../../../src/models/VisibilityAudit'),
  require('../../../src/models/VisibilityAuditLead'),
  require('../../../src/models/VisibilityAuditPage'),
  require('../../../src/models/VisibilityAuditDelivery'),
  require('../../../src/models/PublicToolUsage'),
];
const [VisibilityAudit, VisibilityAuditLead, VisibilityAuditPage] = OrgModels;
const ask = require('../../../src/services/visibilityAudit/ask');
const config = require('../../../src/services/visibilityAudit/config');
const events = require('../../../src/services/visibilityAudit/events');
const pipeline = require('../../../src/services/visibilityAudit/pipeline');
const queue = require('../../../src/services/visibilityAudit/queue');
const resultService = require('../../../src/services/visibilityAudit/result');
const webhooks = require('../../../src/services/visibilityAudit/webhooks');

const RIVALS = ['Radiant Plumbing', 'Moss Heating', 'Barton Drains'];
const TEXT = `Here are good plumbers in Austin:\n1. ${RIVALS[0]}: fast and fair.\n2. ${RIVALS[1]}: open at night.\n3. ${RIVALS[2]}: many reviews.`;
const SITE = {
  v: 1, state: 'ok', reason: null, checks: [], counts: { pass: 0, warn: 0, fail: 0, unknown: 0 }, blockers: [], pagesRead: [],
  identity: { siteName: 'Smith Plumbing', schemaNames: ['Smith Plumbing'], title: 'Smith Plumbing', h1: 'Smith Plumbing', sameAs: [], lang: 'en' },
};
const real = { available: config.available, availableEngines: config.availableEngines, log: console.log, warn: console.warn, error: console.error };

const vendor = { calls: [], sites: 0, research: 0, readings: 0, answer: null, gate: null, read: null };
/** One fake engine call. vendor.answer(engine, question, n) may throw or answer something else. */
async function engineCall(engine, question) {
  vendor.calls.push({ engine, question });
  if (vendor.gate) await vendor.gate(engine, question, vendor.calls.length);
  const own = vendor.answer ? await vendor.answer(engine, question, vendor.calls.length) : undefined;
  if (own !== undefined) return own;
  return { answer: TEXT, citations: [{ url: `https://www.yelp.com/search?find=${engine}`, title: 'Best plumbers in Austin' }], provider: 'fake' };
}

/** One fake analyzer call. vendor.read(items, question, n) may throw or say something else. */
async function readAnswers(items, question) {
  vendor.readings += 1;
  const own = vendor.read ? await vendor.read(items, question, vendor.readings) : undefined;
  if (own !== undefined) return own;
  return items.map(({ text }) => ({ brandRanking: RIVALS.filter((n) => text.includes(n)).map((brandName) => ({ brandName })) }));
}

const logs = [];
const capture = (...args) => { logs.push(args.map(String).join(' ')); };

/** Before every test: fresh fakes, an empty queue and a quiet console. */
function resetRun() {
  Object.assign(vendor, { calls: [], sites: 0, research: 0, readings: 0, answer: null, gate: null, read: null });
  logs.length = 0;
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  config.available = () => true;
  config.availableEngines = () => config.ENGINES;
  comms.mailbox.sent.length = 0;
  comms.mailbox.fail = null;
  comms.setBrand('full');
  webhooks.__setTestDeps({ autoKick: false, post: async () => ({ ok: true, status: 200, reason: null, gone: false }) });
  queue.__test.reset();
  pipeline.__test.resetDeps();
  pipeline.__test.setDeps({
    checkReadiness: async () => { vendor.sites += 1; return { ...SITE }; },
    researchProspect: async ({ count }) => {
      vendor.research += 1;
      return {
        brand: { name: 'Smith Plumbing', spellings: ['Smith Plumbing'], competitors: [], lookalikes: [], businessType: 'plumber' },
        questions: Array.from({ length: count }, (_, i) => ({ id: `q${i + 1}`, text: `Question ${i + 1}: who is a good plumber in Austin?`, intent: 'best' })),
        api: 'template',
      };
    },
    askAll: (p) => ask.askAll({
      ...p,
      deps: { minCallMs: 0, calls: Object.fromEntries(config.ENGINE_IDS.map((id) => [id, (q) => engineCall(id, q)])) },
    }),
    analyzeOne: (p) => resultService.analyzeOne({ ...p, deps: { analyzeAnswersBatch: readAnswers } }),
    analyzeAll: (p) => resultService.analyzeAll({ ...p, deps: { analyzeAnswersBatch: readAnswers } }),
  });
}

function restore() {
  Object.assign(console, { log: real.log, warn: real.warn, error: real.error });
  config.available = real.available;
  config.availableEngines = real.availableEngines;
  comms.restoreBrand();
  webhooks.__resetTestDeps();
  queue.__test.reset();
  pipeline.__test.resetDeps();
}

async function connect() {
  await db.connect();
  for (const Model of OrgModels) await Model.syncIndexes();
}

/** Wait until `check` answers something true. The limit is long for a busy machine; a test that passes never waits for it. */
async function until(check, what = 'the condition', ms = 40000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The handlers of events.js that are still busy. Nobody waits for them in the product. */
const busy = new Set();
for (const name of Object.keys(events).filter((n) => /^on[A-Z]/.test(n))) {
  const handler = events[name];
  events[name] = (...args) => {
    const work = handler(...args);
    busy.add(work);
    work.finally(() => busy.delete(work));
    return work;
  };
}

/** Side effects are fire and forget: wait until they landed. The pause is for the small ones nobody can see (counters). */
const settle = async () => {
  await queue.__test.idle();
  await new Promise((resolve) => setTimeout(resolve, 60));
  while (busy.size) await Promise.all(busy);
};

let pages = 0;
async function seedPage(organizationId, fields = {}) {
  pages += 1;
  return VisibilityAuditPage.create({
    organizationId, slug: `agency-${pages}`, live: true, legalName: 'North Star LLC', privacyUrl: 'https://northstar.test/privacy', ...fields,
  });
}

const FORM = { website: 'https://www.smithplumbing.com/contact', service: 'plumber', area: 'Austin', countryCode: 'US' };
const CONTACT = { email: 'dana@smithplumbing.com', name: 'Dana Smith', phone: null };

module.exports = {
  ...world, mailbox: comms.mailbox, setBrand: comms.setBrand, db, vendor, logs, TEXT, RIVALS, SITE, FORM, CONTACT,
  VisibilityAudit, VisibilityAuditLead, VisibilityAuditPage, ask, config, events, pipeline, queue, webhooks,
  connect, resetRun, restore, until, settle, seedPage,
};
