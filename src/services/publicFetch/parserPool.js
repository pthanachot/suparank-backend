'use strict';

/**
 * Reads pages and long robots.txt files off the main thread. They come from
 * strangers, and one built for it can keep a parser busy for minutes. Here it
 * costs one worker PARSE_TIMEOUT_MS at most: the worker is stopped, a new one
 * starts, and the page answers TOO_LARGE. The app's event loop never waits.
 *
 * Nobody can fill the line for the others: visitors are served in turn, a job
 * whose call has ended leaves the line (or its worker is stopped), and the
 * line is limited by count and by bytes, per visitor and for everybody.
 */
const path = require('path');
const { Worker } = require('worker_threads');
const { PublicFetchError, TEXT } = require('./errors');
const { Turns } = require('./turns');

const POOL_SIZE = 2;
const PARSE_TIMEOUT_MS = 5000;
const WORKER_HEAP_MB = 256;
const MB = 1024 * 1024;
// One visitor may run 3 calls of 10 pages of at most 3 MB. Honest pages are about 100 KB.
const LINE = Object.freeze({ JOBS: 400, BYTES: 128 * MB, VISITOR_JOBS: 100, VISITOR_BYTES: 48 * MB });
// The last quarter of the line is for visitors with little in it: one call of 10 pages.
const LITTLE = Object.freeze({ JOBS: 10, BYTES: 4 * MB });
const OPEN_TO_ALL = 0.75;

const idle = [];
const waiting = new Turns();
const held = new Map(); // visitor -> { jobs, bytes } in the line
let heldBytes = 0;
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
  worker.on('message', ({ id, facts, size: chars = 0 }) => {
    if (!slot.job || slot.job.id !== id) return;
    settle(slot, facts, chars);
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

function settle(slot, facts, chars = 0) {
  const { job } = slot;
  slot.job = null;
  clearTimeout(job.timer);
  job.forget();
  const { room } = job;
  if (facts && room) room.left -= chars;
  if (facts && (!room || room.left >= 0)) job.resolve(facts);
  else job.reject(new PublicFetchError(job.stopped ? 'TIMEOUT' : 'TOO_LARGE'));
}

function stop(slot) {
  slot.worker.terminate().catch(() => {});
  slot.lost();
}

/** Counts a job in or out of the line. */
function count(job, sign) {
  const mine = held.get(job.visitor) || { jobs: 0, bytes: 0 };
  mine.jobs += sign;
  mine.bytes += sign * job.bytes;
  heldBytes += sign * job.bytes;
  if (mine.jobs) held.set(job.visitor, mine);
  else held.delete(job.visitor);
}

function hasRoom({ visitor, bytes }) {
  const mine = held.get(visitor) || { jobs: 0, bytes: 0 };
  const part = mine.jobs < LITTLE.JOBS && mine.bytes + bytes <= LITTLE.BYTES ? 1 : OPEN_TO_ALL;
  return waiting.length < LINE.JOBS * part && heldBytes + bytes <= LINE.BYTES * part && mine.jobs < LINE.VISITOR_JOBS && mine.bytes + bytes <= LINE.VISITOR_BYTES;
}

function pump() {
  while (waiting.length) {
    const slot = idle.pop() || (size < POOL_SIZE ? startWorker() : null);
    if (!slot) return;
    const job = waiting.shift();
    count(job, -1);
    slot.job = job;
    job.slot = slot;
    slot.worker.ref();
    job.timer = setTimeout(() => stop(slot), options.timeoutMs);
    slot.worker.postMessage({ id: job.id, kind: job.kind, job: job.input });
  }
}

/**
 * One job for a worker (parseWorker.js says what each `kind` does).
 * Rejects with TOO_LARGE when it takes too long, and with TIMEOUT when
 * `signal` ends it first or the line is full.
 * @param {string} kind
 * @param {object} input
 * @param {object} [o]
 * @param {AbortSignal} [o.signal] aborts when nobody waits for the answer any more
 * @param {string} [o.visitor] whose turn it uses
 * @param {number} [o.bytes] about how much memory `input` takes
 * @param {{ left: number }} [o.room] how many characters of facts the whole call may still get
 */
function runInWorker(kind, input, { signal = null, visitor = '', bytes = 0, room = null } = {}) {
  return new Promise((resolve, reject) => {
    const job = { id: nextId, kind, input, visitor, bytes, room, resolve, reject, timer: null, slot: null, stopped: false, forget: () => {} };
    nextId += 1;
    if (signal && signal.aborted) { reject(new PublicFetchError('TIMEOUT')); return; }
    if (!hasRoom(job)) { reject(new PublicFetchError('TIMEOUT', TEXT.BUSY)); return; }
    if (signal) {
      const onAbort = () => {
        job.stopped = true;
        if (job.slot) { stop(job.slot); return; }
        waiting.remove(visitor, job);
        count(job, -1);
        reject(new PublicFetchError('TIMEOUT'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      job.forget = () => signal.removeEventListener('abort', onAbort);
    }
    waiting.push(visitor, job);
    count(job, 1);
    pump();
  });
}

/** parsePage(input) in a worker. Its own bytes: a small Buffer is a view on a shared 8 KB pool. */
const parseInWorker = (input, o = {}) => runInWorker('page', { ...input, bytes: new Uint8Array(input.bytes) }, { ...o, bytes: input.bytes.length });

module.exports = {
  parseInWorker,
  runInWorker,
  PARSE_TIMEOUT_MS,
  LINE,
  _setOptions: (over) => { options = { ...options, ...over }; },
  _drop: () => { for (const s of [...idle]) { s.worker.terminate().catch(() => {}); s.lost(); } },
  _state: () => ({ waiting: waiting.length, bytes: heldBytes, visitors: held.size, workers: size }),
};
