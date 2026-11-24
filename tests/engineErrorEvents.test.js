/**
 * QA c01 (leak routes 2 and 3): engine-relayed SSE `error` events.
 *
 * The backend forwards the engine's SSE bytes. The stream tap that already
 * parses events for usage now also returns the bytes to forward: unchanged for
 * everything except an `error` event (and a `complete` carrying an error
 * string), whose text is replaced with clientPresenter copy keyed by the
 * engine's code. The raw text is logged with a reference id. What the tap
 * RECORDS (stop reason, writes, text) still comes from the engine's own event.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const aiController = require('../src/controllers/aiController');
const clientPresenter = require('../src/services/clientPresenter');

const { streams } = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'sse', 'engine-error-streams.json'), 'utf8'));
const wire = (events) => Buffer.from(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), 'utf8');
const parse = (buf) => buf.toString('utf8').split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));

/** Run a recorded stream through the tap in chunks of `size` bytes. */
function relay(name, size = Infinity) {
  const input = wire(streams[name]);
  const logs = [];
  const orig = console.error;
  console.error = (...a) => { logs.push(a.map(String).join(' ')); };
  const tap = aiController.makeUsageTap();
  const out = [];
  try {
    for (let i = 0; i < input.length; i += size) out.push(tap.addChunk(input.subarray(i, Math.min(input.length, i + size))));
    out.push(tap.flush());
  } finally { console.error = orig; }
  const output = Buffer.concat(out);
  return { input, output, events: parse(output), logs, tap };
}

const LEAKS = /old_string|new_string|EditTool|plan mode:|autonomous agent|panic|runtime error|strategy declared|in flight|session\b|max turns exceeded/i;

test('a stream with no error event is forwarded byte for byte, at any chunking', () => {
  for (const size of [Infinity, 1, 2, 3, 7, 64]) {
    const r = relay('clean', size);
    assert.ok(r.output.equals(r.input), `chunk size ${size}`);
    assert.equal(r.logs.length, 0);
  }
});

test('non-error events around an error keep their original bytes (Thai text, em dash in the document)', () => {
  for (const size of [Infinity, 1, 5, 33]) {
    const r = relay('repeatedToolFailure', size);
    const inLines = r.input.toString('utf8').split('\n');
    const outLines = r.output.toString('utf8').split('\n');
    assert.equal(outLines.length, inLines.length, `chunk size ${size}`);
    inLines.forEach((l, i) => {
      if (!l.includes('"type":"error"')) assert.equal(outLines[i], l, `line ${i} at chunk size ${size}`);
    });
    assert.ok(!r.output.toString('utf8').includes('�'), 'no broken characters');
  }
});

test('repeated_tool_failure: tool wording is replaced, code kept, raw text logged with the reference', () => {
  const r = relay('repeatedToolFailure');
  const err = r.events.find((e) => e.type === 'error');
  assert.equal(err.code, 'repeated_tool_failure');
  assert.equal(err.error, clientPresenter.ENGINE_EVENT_COPY.repeated_tool_failure);
  assert.ok(!LEAKS.test(err.error));
  assert.match(err.ref, /^[0-9a-f]{8}$/);
  assert.equal(r.logs.length, 1);
  assert.ok(r.logs[0].includes(err.ref) && r.logs[0].includes('old_string and new_string'), r.logs[0]);
  // What is recorded comes from the engine's own events.
  const snap = r.tap.snapshot();
  assert.equal(snap.stopReason, 'repeated_tool_failure');
  assert.equal(snap.docWrites, 1);
  assert.equal(snap.documentChanged, true);
  assert.equal(snap.inputTokens, 5200);
});

test('an error with no code and developer wording gets the generic line with a reference', () => {
  const r = relay('planModeAutonomous');
  const [err] = r.events;
  assert.equal(err.type, 'error');
  assert.match(err.error, /^Something went wrong on our side\. Try again\. If it keeps happening, contact support and quote reference [0-9a-f]{8}\.$/);
  assert.ok(err.error.includes(err.ref));
  assert.ok(!LEAKS.test(err.error));
  assert.ok(r.logs[0].includes('autonomous agent cannot run while session is in plan mode'));
});

test('an unknown code keeps its code (the frontend branches on it) and gets the generic line', () => {
  const r = relay('unknownCode');
  const [err] = r.events;
  assert.equal(err.code, 'strategy_mode_unknown');
  assert.match(err.error, /quote reference [0-9a-f]{8}\.$/);
  assert.ok(!LEAKS.test(err.error));
  assert.equal(r.tap.snapshot().stopReason, 'strategy_mode_unknown');
});

test('truncation and panic events: copy by code, developer detail never forwarded', () => {
  const t = relay('truncation');
  const terr = t.events.find((e) => e.type === 'error');
  assert.equal(terr.code, 'max_turns');
  assert.equal(terr.error, clientPresenter.ENGINE_EVENT_COPY.max_turns);
  assert.equal('detail' in terr, false);
  assert.ok(t.logs[0].includes('max turns exceeded'));
  assert.equal(t.tap.snapshot().stopReason, 'max_turns');

  const p = relay('panic');
  const [perr] = p.events;
  assert.equal(perr.code, 'internal_error');
  assert.equal('detail' in perr, false);
  assert.ok(!LEAKS.test(JSON.stringify(perr)));
  assert.ok(p.logs[0].includes('index out of range'));
});

test('busy keeps its code and reads as the busy sentence', () => {
  const [err] = relay('busy').events;
  assert.equal(err.code, 'busy');
  assert.equal(err.error, clientPresenter.ERROR_COPY.busy.message);
});

test('sentences the engine already words for the writer pass through unchanged', () => {
  for (const name of ['providerBusy', 'planLocked']) {
    const r = relay(name, 9);
    assert.ok(r.output.equals(r.input), name);
    assert.equal(r.logs.length, 0, name);
  }
});

test('a complete event that carries an error string is presented the same way; its other fields are kept', () => {
  const r = relay('completeWithError');
  const [done] = r.events;
  assert.equal(done.type, 'complete');
  assert.deepEqual(done.completion, { stopReason: 'stale' });
  assert.ok(!LEAKS.test(done.error));
  assert.match(done.error, /quote reference/);
  assert.equal(r.tap.snapshot().stopReason, 'stale');
});

test('an error event split across chunks is never forwarded half-rewritten', () => {
  const input = wire(streams.repeatedToolFailure);
  const tap = aiController.makeUsageTap();
  const orig = console.error;
  console.error = () => {};
  try {
    let sent = '';
    for (let i = 0; i < input.length; i += 11) {
      sent += tap.addChunk(input.subarray(i, Math.min(input.length, i + 11))).toString('utf8');
      assert.ok(!/old_string/.test(sent), `raw engine text reached the client by byte ${i}`);
    }
  } finally { console.error = orig; }
});

test('a stream that ends without a final newline still delivers its last bytes', () => {
  const tap = aiController.makeUsageTap();
  const a = tap.addChunk(Buffer.from('data: {"type":"text_delta","textDelta":"hi"}\n\ndata: {"type":"text_'));
  assert.equal(a.toString(), 'data: {"type":"text_delta","textDelta":"hi"}\n\n');
  assert.equal(tap.flush().toString(), 'data: {"type":"text_');
  assert.equal(tap.flush().length, 0);
});

test('no em dash in any engine-event copy', () => {
  for (const [code, msg] of Object.entries(clientPresenter.ENGINE_EVENT_COPY)) {
    assert.ok(!msg.includes('—'), code);
  }
});

test('presentEngineEvent leaves non-error events alone (same object back)', () => {
  for (const ev of [{ type: 'text_delta', textDelta: 'x' }, { type: 'complete', completion: { stopReason: 'done' } }, { type: 'warning', code: 'context_unavailable', error: 'x' }, null]) {
    assert.equal(clientPresenter.presentEngineEvent(ev), ev);
  }
});
