/**
 * QA R5 E1: how a route handler learns that its client went away.
 *
 * Over a real loopback HTTP connection, with express.json() reading the body
 * and the handler awaiting before it listens, the way the /ai routes run.
 * Pins the root cause too: req.on('close') never fires there (which left the
 * agent route's detach and the chat route's lock release dead), while the
 * response's close does.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { onClientGone } = require('../src/utils/clientGone');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One SSE-like request. `client` is 'abort' (leaves mid-stream), 'stay' (reads
 * to the end) or 'early' (leaves before the handler listens).
 */
async function exchange(client) {
  const seen = { gone: 0, reqClose: 0 };
  const app = express();
  app.use(express.json());
  let done;
  const finished = new Promise((r) => { done = r; });
  app.post('/run', async (req, res) => {
    await wait(client === 'early' ? 150 : 20); // the handler's awaited setup
    req.on('close', () => { seen.reqClose++; });
    onClientGone(req, res, () => { seen.gone++; });
    if (!res.destroyed) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: start\n\n');
    }
    const tick = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write('data: tick\n\n'); }, 20);
    setTimeout(() => {
      clearInterval(tick);
      if (!res.writableEnded) res.end();
      setTimeout(done, 60);
    }, 300);
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  const ctrl = new AbortController();
  const request = fetch(`http://127.0.0.1:${port}/run`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ goal: 'x' }), signal: ctrl.signal,
  });
  request.catch(() => { /* an aborted request rejects; the branches below handle it */ });
  try {
    if (client === 'early') {
      await wait(40);
      ctrl.abort();
    } else {
      const reader = (await request).body.getReader();
      await reader.read();
      if (client === 'abort') setTimeout(() => ctrl.abort(), 80);
      try { for (;;) { const { done: end } = await reader.read(); if (end) break; } } catch { /* aborted */ }
    }
  } catch { /* the aborted request */ }
  await finished;
  await new Promise((r) => server.close(r));
  return seen;
}

test('a client that leaves mid-stream is reported once; the request close never fires', async () => {
  assert.deepEqual(await exchange('abort'), { gone: 1, reqClose: 0 });
});

test('a client that stays to the end is never reported (the response closes after it ended)', async () => {
  assert.deepEqual(await exchange('stay'), { gone: 0, reqClose: 0 });
});

test('a client that left before the handler listened is reported at once (the response is already destroyed)', async () => {
  assert.deepEqual(await exchange('early'), { gone: 1, reqClose: 0 });
});

test('test doubles: no response emitter falls back to the request listener; null request means response only', () => {
  const reqCbs = [];
  const req = { on: (ev, cb) => { if (ev === 'close') reqCbs.push(cb); } };
  let gone = 0;
  onClientGone(req, { writableEnded: false }, () => { gone++; });
  assert.equal(reqCbs.length, 1);
  reqCbs[0]();
  reqCbs[0]();
  assert.equal(gone, 1, 'once');
  onClientGone(null, { writableEnded: false }, () => { gone++; });
  assert.equal(gone, 1, 'no emitter anywhere: nothing to listen to');
  const resCbs = [];
  const res = { writableEnded: true, on: (ev, cb) => { if (ev === 'close') resCbs.push(cb); } };
  onClientGone(req, res, () => { gone++; });
  resCbs[0]();
  assert.equal(gone, 1, 'a response that ended is not a departure');
});
