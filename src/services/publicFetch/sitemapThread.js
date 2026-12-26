'use strict';

/**
 * SitemapReader in a thread of its own. One thread reads all sitemaps: each
 * reader has at most one block on its way, so they take turns by themselves,
 * and a download waits until its last block is read. A block is small, so a
 * hostile file cannot hold the thread for long at a time, and each file has a
 * limit for its reading time in all (sitemapWorker.js), which ends in TOO_LARGE.
 *
 *   const reader = openReader({ url, contentType, now });
 *   await reader.write(bytes)            false: enough read, stop the download
 *   await reader.end({ bytes, truncated })   what SitemapReader.result gives
 *   reader.close()                       always, also after an error
 */
const path = require('path');
const { Worker } = require('worker_threads');
const { PublicFetchError } = require('./errors');

const BLOCK_BYTES = 64 * 1024;
const HEAP_MB = 512; // sitemap.js keeps at most 96 MB of JSON, which takes about three times that as objects
const SILENT_MS = 10_000; // no answer to anything for this long: the thread hangs

let current = null; // { worker, asked: Map(id -> { resolve, reject }), timer, dead }
let nextId = 1;

function startThread() {
  const worker = new Worker(path.join(__dirname, 'sitemapWorker.js'), { resourceLimits: { maxOldGenerationSizeMb: HEAP_MB } });
  const thread = { worker, asked: new Map(), timer: null, dead: false };
  worker.unref(); // an idle thread never keeps the process alive
  const lost = () => {
    if (thread.dead) return;
    thread.dead = true;
    if (current === thread) current = null;
    clearTimeout(thread.timer);
    for (const { reject } of thread.asked.values()) reject(new PublicFetchError('TOO_LARGE'));
    thread.asked.clear();
  };
  thread.hang = () => { worker.terminate().catch(() => {}); lost(); };
  worker.on('message', ({ id, value, failed }) => {
    const job = thread.asked.get(id);
    thread.asked.delete(id);
    clearTimeout(thread.timer);
    if (thread.asked.size) thread.timer = setTimeout(thread.hang, SILENT_MS);
    else worker.unref();
    if (!job) return;
    if (failed) job.reject(new PublicFetchError('TOO_LARGE'));
    else job.resolve(value);
  });
  worker.on('error', lost); // out of memory, or a crash
  worker.on('exit', lost);
  return thread;
}

function openReader(options) {
  if (!current) current = startThread();
  const thread = current;
  const id = nextId;
  nextId += 1;
  thread.worker.postMessage({ id, op: 'open', data: options });

  const ask = (op, data, moved = []) => new Promise((resolve, reject) => {
    if (thread.dead) { reject(new PublicFetchError('TOO_LARGE')); return; }
    if (!thread.asked.size) {
      thread.worker.ref();
      thread.timer = setTimeout(thread.hang, SILENT_MS);
    }
    thread.asked.set(id, { resolve, reject });
    thread.worker.postMessage({ id, op, data }, moved);
  });

  let pieces = [];
  let size = 0;
  const flush = () => {
    const block = new Uint8Array(size);
    let at = 0;
    for (const p of pieces) { block.set(p, at); at += p.length; }
    pieces = [];
    size = 0;
    return ask('write', block, [block.buffer]);
  };

  return {
    async write(bytes) {
      pieces.push(bytes);
      size += bytes.length;
      return size < BLOCK_BYTES ? true : flush();
    },
    async end(how) {
      if (size) await flush();
      return ask('end', how);
    },
    close() {
      pieces = [];
      if (!thread.dead) thread.worker.postMessage({ id, op: 'close' });
    },
  };
}

module.exports = { openReader, BLOCK_BYTES };
