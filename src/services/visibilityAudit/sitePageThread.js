'use strict';

/**
 * AI Audits: reads a stranger's page in its own thread, with a hard stop.
 *
 * A small page can be built so that parsing it takes minutes. On the main
 * thread that would stop the whole API, and no deadline can interrupt it. A
 * thread can be ended from outside at any moment, also in the middle of a
 * loop, and its memory limit is its own.
 *
 * One new thread per page: nothing of one website can reach the next one. The
 * thread gets the HTML that siteFetch.js downloaded and nothing else. It never
 * opens a connection, so the address checks stay in one place.
 */

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

/** Time for one page, from the moment the thread is ready. An ordinary page of 1 MB takes about half a second. */
const PAGE_MS = 3 * 1000;
/** Starting the thread and loading the parser. The page has no part in this. */
const START_MS = 10 * 1000;
const LIMITS = Object.freeze({ maxOldGenerationSizeMb: 160, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 });

if (!isMainThread && workerData && workerData.job === 'visibility-audit-page') {
  const { readRaw } = require('./sitePage');
  parentPort.once('message', ({ html, opts }) => {
    // Too deep for the parser: a RangeError here, not a crash.
    let page = null;
    try { page = readRaw(html, opts); } catch { /* could not read */ }
    parentPort.postMessage({ page });
  });
  parentPort.postMessage({ ready: true });
}

/**
 * The facts of a page (sitePage.readRaw), or null when it could not be read:
 * too slow, too much memory, a crash. Never throws, never waits longer than
 * its limits.
 * @param {string} html
 * @param {object} opts for readRaw
 * @param {{ pageMs?: number, startMs?: number, limits?: object }} [limits]
 * @returns {Promise<object|null>}
 */
function readPageApart(html, opts, { pageMs = PAGE_MS, startMs = START_MS, limits = LIMITS } = {}) {
  return new Promise((resolve) => {
    let worker;
    let timer = null;
    const end = (page) => {
      clearTimeout(timer);
      resolve(page);
      // Ends a loop too. An error of a thread that is being ended says nothing.
      worker.removeAllListeners();
      worker.on('error', () => {});
      worker.terminate().catch(() => {});
    };
    try {
      worker = new Worker(__filename, {
        workerData: { job: 'visibility-audit-page' }, env: {}, execArgv: [], resourceLimits: { ...limits },
      });
    } catch {
      resolve(null);
      return;
    }
    timer = setTimeout(() => end(null), Math.max(1, startMs));
    worker.on('error', () => end(null));
    worker.on('messageerror', () => end(null));
    worker.on('exit', () => end(null));
    worker.on('message', (msg) => {
      if (!msg.ready) {
        end(msg.page || null);
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => end(null), Math.max(1, pageMs));
      try { worker.postMessage({ html, opts }); } catch { end(null); }
    });
  });
}

module.exports = { readPageApart, PAGE_MS };
