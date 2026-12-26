'use strict';

// Worker thread of parserPool: one job in, its facts out.
const { parentPort } = require('worker_threads');
const { parsePage } = require('./parsePage');
const robots = require('./robots');

/**
 * The most text the facts of one page may hold. A page of 3 MB cannot honestly
 * give more than it has, so whatever is bigger was multiplied on the way. It
 * must never reach the app's own thread, which is not limited in memory.
 */
const MAX_FACTS_CHARS = 5_000_000;

const JOBS = {
  page: parsePage,
  robotsFile: ({ text, status, origin }) => robots.readRules(text, status, origin),
  ourRules: ({ text }) => ({ rules: robots.ourRules(text) }),
  allows: ({ rules, path }) => ({ allowed: robots.allows(rules, path) }),
};

parentPort.on('message', ({ id, kind, job }) => {
  try {
    const facts = JOBS[kind](job);
    const size = JSON.stringify(facts).length;
    parentPort.postMessage(size > MAX_FACTS_CHARS ? { id, facts: null } : { id, facts, size });
  } catch {
    parentPort.postMessage({ id, facts: null });
  }
});
