'use strict';

/**
 * Reads pages off the main thread. The pages come from strangers, and a page
 * built for it can keep an HTML parser busy for minutes. Here it costs one
 * worker PARSE_TIMEOUT_MS at most: the worker is stopped, a new one starts,
 * and the page answers TOO_LARGE. The app's event loop never waits.
 */
const path = require('path');
const { Worker } = require('worker_threads');
const { PublicFetchError } = require('./errors');

const POOL_SIZE = 2;
const PARSE_TIMEOUT_MS = 5000;
const WORKER_HEAP_MB = 256;

const idle = [];
const waiting = [];
let size = 0;
let nextId = 1;
let options = { timeoutMs: PARSE_TIMEOUT_MS, file: path.join(__dirname, 'parseWorker.js') };

function startWorker() {
  size += 1;
  const worker = new Worker(options.file, { resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB } });
  const slot = { worker, job: null };
  worker.unref(); // an idle worker never keeps the process alive
  const lost = () => {
    if (slot.dead) return;
    slot.dead = true;
    size -= 1;
    const i = idle.indexOf(slot);
    if (i >= 0) idle.splice(i, 1);
    if (slot.job) settle(slot, null);
    pump();
  };
  worker.on('message', ({ id, facts }) => {
    if (!slot.job || slot.job.id !== id) return;
    settle(slot, facts);
    if (slot.dead) return;
    worker.unref();
    idle.push(slot);
    pump();
  });
  worker.on('error', lost); // out of memory, or a crash
  worker.on('exit', lost);
  slot.lost = lost;
  return slot;
}

function settle(slot, facts) {
  const { job } = slot;
  slot.job = null;
  clearTimeout(job.timer);
  if (facts) job.resolve(facts);
  else job.reject(new PublicFetchError('TOO_LARGE'));
}

function pump() {
  while (waiting.length) {
    const slot = idle.pop() || (size < POOL_SIZE ? startWorker() : null);
    if (!slot) return;
    const job = waiting.shift();
    slot.job = job;
    slot.worker.ref();
    job.timer = setTimeout(() => {
      slot.worker.terminate().catch(() => {});
      slot.lost();
    }, options.timeoutMs);
    slot.worker.postMessage({ id: job.id, job: job.input });
  }
}

/** parsePage(input) in a worker. Rejects with TOO_LARGE when the page takes too long to read. */
function parseInWorker(input) {
  return new Promise((resolve, reject) => {
    // Its own bytes: a small Buffer is a view on a shared 8 KB pool.
    waiting.push({ id: nextId, input: { ...input, bytes: new Uint8Array(input.bytes) }, resolve, reject, timer: null });
    nextId += 1;
    pump();
  });
}

module.exports = {
  parseInWorker,
  PARSE_TIMEOUT_MS,
  _setOptions: (over) => { options = { ...options, ...over }; },
  _drop: () => { for (const s of [...idle]) { s.worker.terminate().catch(() => {}); s.lost(); } },
};
