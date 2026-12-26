'use strict';

// The thread behind sitemapThread: one SitemapReader per id, one block at a time.
const { parentPort } = require('worker_threads');
const { SitemapReader } = require('./sitemap');

/** Reading time of one file in all. An honest file of 50 MB takes 0.7 s on a laptop, so a slow server has room too. */
const MAX_WORK_MS = 6000;

const readers = new Map(); // id -> { reader, work }

function drop(id) {
  const one = readers.get(id);
  if (one) one.reader.release();
  readers.delete(id);
}

parentPort.on('message', ({ id, op, data }) => {
  if (op === 'open') { readers.set(id, { reader: new SitemapReader(data), work: 0, max: data.workMs ?? MAX_WORK_MS }); return; }
  if (op === 'close') { drop(id); return; }
  const one = readers.get(id);
  if (!one) { parentPort.postMessage({ id, failed: true }); return; }
  try {
    const t = performance.now();
    const value = op === 'end' ? one.reader.result(data) : one.reader.write(Buffer.from(data.buffer, data.byteOffset, data.length));
    one.work += performance.now() - t;
    if (one.work > one.max) throw new Error('too much work');
    parentPort.postMessage({ id, value });
  } catch {
    drop(id);
    parentPort.postMessage({ id, failed: true });
  }
});
