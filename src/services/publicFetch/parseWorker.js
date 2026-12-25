'use strict';

// Worker thread of parserPool: one page in, its facts out.
const { parentPort } = require('worker_threads');
const { parsePage } = require('./parsePage');

parentPort.on('message', ({ id, job }) => {
  try {
    parentPort.postMessage({ id, facts: parsePage(job) });
  } catch {
    parentPort.postMessage({ id, facts: null });
  }
});
