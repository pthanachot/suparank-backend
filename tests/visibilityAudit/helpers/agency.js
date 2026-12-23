'use strict';

/**
 * AI Audits, the agency's side in tests: an organization on a real plan, leads
 * with finished reports, and a way to call a controller handler. In-memory
 * Mongo, no vendor (fake keys, blocked network, no scan, no audit run), no email.
 *
 * Require this file first: comms.js replaces the email service.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';
// Every engine counts as available. Nothing calls them.
process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
process.env.TRACKER_SCRAPER_ENGINES = 'chatgpt,gemini';
process.env.PERPLEXITY_API_KEY = 'test';
process.env.ANTHROPIC_API_KEY = 'test';
delete process.env.TRACKER_GOOGLE_ENGINES;

// Two stops, because the keys above make the vendor code believe it may call.
// 1. No request leaves this process. Never restored: background work (the
//    first scan of a new monitor) can outlive the test that started it.
const network = [];
globalThis.fetch = async (input) => {
  const host = new URL(typeof input === 'string' ? input : input.url || String(input)).hostname;
  network.push(host);
  throw new Error(`tests/visibilityAudit: the network is blocked (${host})`);
};

const comms = require('./comms');
// 2. A tracker scan ends before it asks anybody. The controller takes runScan
//    when it loads, so this has to come first.
if (require.cache[require.resolve('../../../src/controllers/aiTrackerController')]) throw new Error('require helpers/agency.js first');
const scans = [];
require('../../../src/services/aiTrackerScanEngine').runScan = async () => {
  scans.push(Date.now());
  throw new Error('tests/visibilityAudit: scans are off');
};

const world = require('./world');
const db = require('../../aiTracker/helpers/db');
const mongoose = require('mongoose');
const VisibilityAuditLead = require('../../../src/models/VisibilityAuditLead');
const leadState = require('../../../src/services/visibilityAudit/leadState');
const queue = require('../../../src/services/visibilityAudit/queue');

queue.kick = () => {};

const HOUR = 60 * 60 * 1000;
const ago = (hours) => new Date(Date.now() - hours * HOUR);

const QUESTIONS = [
  'Who is the best plumber in Austin?', 'Which plumber in Austin comes the same day?', 'Emergency plumber Austin', 'Best rated plumber in Austin',
  'Affordable plumber in Austin', 'Plumber for a water heater in Austin', 'Plumber for a small office in Austin', 'Who fixes a leaking pipe in Austin?',
].map((text, i) => ({ id: `q${i + 1}`, text, kind: 'template', intent: 'best' }));
const ENGINE_IDS = ['chatgpt', 'gemini', 'ai_overview', 'perplexity', 'claude'];

/** A frozen result with everything the agency's views read. */
function resultOf({ named = 0, measured = 36, open = ['q1', 'q2', 'q3', 'q4', 'q5'], rivals, business = 'Smith Plumbing', headline } = {}) {
  const rivalsAll = rivals || [
    { name: 'Radiant Plumbing', named: 19, percent: 53, ahead: true, listed: true },
    { name: 'ABC Home', named: 11, percent: 31, ahead: true, listed: true },
    { name: 'Yelp', named: 6, percent: 17, ahead: false, listed: true },
    { name: 'One Time Rooter', named: 1, percent: 3, ahead: false, listed: false },
  ];
  return {
    business: { name: business, host: 'smithplumbing.com', service: 'plumber', area: 'Austin', country: 'United States' },
    checkedAt: '2026-12-20T10:00:00.000Z',
    headline: headline || (named === 0 ? 'none' : 'low'),
    score: { value: Math.round((100 * named) / measured), level: 'rarely', named, measured },
    engines: ENGINE_IDS.map((id) => ({ id, label: id, asked: id === 'claude' ? 4 : 8, measured: id === 'claude' ? 4 : 8, named: 0, noAnswer: 0, failed: 0, from: 'app' })),
    rivals: rivalsAll.filter((r) => r.listed),
    rivalsAll,
    businessesNamed: rivalsAll.length,
    readiness: { state: 'ok', passed: 7, counted: 12, checks: [] },
    fixes: [{ id: 'robots', area: 'access', title: 'Let AI crawlers read your site' }],
    openQuestions: open.map((id) => ({ id, text: QUESTIONS.find((q) => q.id === id).text, rivals: ['Radiant Plumbing', 'ABC Home'] })),
    summary: {
      score: Math.round((100 * named) / measured), named, measured,
      topRival: rivalsAll.length ? rivalsAll[0].name : null, topRivalNamed: rivalsAll.length ? rivalsAll[0].named : null, topFix: 'Let AI crawlers read your site',
    },
  };
}

/** A lead of `orgId` with a finished report whose link opens. */
async function seedReport(orgId, { lead: leadFields = {}, audit: auditFields = {}, result } = {}) {
  const lead = await world.seedLead(orgId, { businessName: 'Smith Plumbing', ...leadFields });
  const { audit, token } = await comms.seedAudit(lead, {
    questions: QUESTIONS, engines: ENGINE_IDS, result: result || resultOf(), startedAt: ago(48), finishedAt: ago(48), ...auditFields,
  });
  await leadState.attach(lead._id, audit.toObject());
  return { lead: await VisibilityAuditLead.findById(lead._id).lean(), audit, token };
}

/** The org as the controller hands it over (a lean row). */
const plain = (org) => (typeof org.toObject === 'function' ? org.toObject() : org);

function makeReq({ user, orgId, params = {}, body = {}, query = {} }) {
  return {
    user: { userId: String(user._id || user), email: user.email || 'user@agency.test' },
    params: { orgId: String(orgId), ...params }, body, query, headers: {}, cookies: {}, ip: '127.0.0.1', get: () => undefined,
  };
}

/** Run an Express handler. Answers { status, body, headers, sent }. */
async function call(handler, req) {
  const out = { status: 200, body: null, headers: {}, sent: null };
  const res = {
    headersSent: false,
    status(code) { out.status = code; return res; },
    set(name, value) { out.headers[name.toLowerCase()] = value; return res; },
    json(body) { out.body = body; res.headersSent = true; return res; },
    send(content) { out.sent = content; res.headersSent = true; return res; },
  };
  await handler(req, res);
  return out;
}

/** The refusal a promise rejects with, or a failure when it does not. */
async function refused(promise) {
  try {
    await promise;
  } catch (err) {
    return { status: err.status, code: err.code, field: err.field || (err.extra && err.extra.field) || null, message: err.message, ...(err.extra || {}) };
  }
  throw new Error('expected a refusal');
}

module.exports = { ...comms, ...world, network, scans, seedAudit: comms.seedAudit, db, mongoose, HOUR, ago, QUESTIONS, ENGINE_IDS, resultOf, seedReport, plain, makeReq, call, refused };
