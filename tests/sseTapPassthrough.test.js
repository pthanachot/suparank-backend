/**
 * Review of the SSE stream tap (aiController.makeUsageTap): every AI stream
 * passes through it, so everything that is not an engine `error` event must
 * come out byte for byte, at once, whatever the chunk boundaries are.
 *
 * Property tests with a seeded generator (no network, no database).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const aiController = require('../src/controllers/aiController');
const clientPresenter = require('../src/services/clientPresenter');

// Deterministic PRNG (mulberry32) so a failure can be replayed from its seed.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const quiet = (fn) => {
  const e = console.error; const w = console.warn;
  console.error = () => {}; console.warn = () => {};
  try { return fn(); } finally { console.error = e; console.warn = w; }
};

/** Feed `input` through a fresh tap, cut at the given offsets. */
function relayAt(input, cuts) {
  const tap = aiController.makeUsageTap();
  const out = [];
  let prev = 0;
  for (const c of [...cuts, input.length]) {
    if (c <= prev) continue;
    out.push(tap.addChunk(Buffer.from(input.subarray(prev, c))));
    prev = c;
  }
  out.push(tap.flush());
  return { output: Buffer.concat(out), tap };
}
function randomCuts(rand, len, n) {
  const s = new Set();
  for (let i = 0; i < n; i++) s.add(1 + Math.floor(rand() * (len - 1)));
  return [...s].sort((x, y) => x - y);
}

const THAI = 'การเขียนบทความ SEO ที่ดีต้องมีโครงสร้างชัดเจน';
const EMOJI = 'Launch 🚀 day 👩‍👩‍👧‍👦 done ✅';
const ev = (e) => `data: ${JSON.stringify(e)}\n\n`;

// A stream with every wire shape the tap must leave alone.
const MIXED = Buffer.from([
  ': ping\n\n',
  ev({ type: 'session_init', sessionId: 's1' }),
  ev({ type: 'text_delta', textDelta: THAI }),
  ev({ type: 'text_delta', textDelta: EMOJI }),
  ': keep-alive comment with data: {"type":"error","error":"not an event"}\n\n',
  'event: message\nid: 7\nretry: 3000\ndata: {"type":"thinking_delta","textDelta":"multi"}\ndata: {"type":"thinking_delta","textDelta":"line"}\n\n',
  'data:{"type":"text_delta","textDelta":"no space after the colon"}\n\n',
  'data: [DONE-ish]\n\n',
  'data: not json at all\n\n',
  ev({ type: 'usage', usage: { input_tokens: 1200, output_tokens: 30 }, model: 'm1' }),
  ev({ type: 'tool_start', toolName: 'EditTool' }),
  ev({ type: 'document_diff', documentContent: `# ${THAI}\n\n${EMOJI} — body`, patches: [{ op: 'replace', value: THAI }] }),
  ev({ type: 'warning', code: 'context_unavailable', error: 'kept as is' }),
  ev({ type: 'usage', usage: { input_tokens: 2100, output_tokens: 55 }, model: 'm2' }),
  ev({ type: 'image_usage', fullText: JSON.stringify({ images: 2, model: 'img-1' }) }),
  ev({ type: 'complete', fullText: 'Done.', completion: { stopReason: 'done', documentChanged: true, finalText: 'All set.' } }),
  'data: [DONE]\n\n',
].join(''), 'utf8');

test('property: a stream with no error event is identical at 300 random chunkings (Thai, emoji, comments, multi-line data, event: lines)', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const rand = rng(seed);
    const cuts = randomCuts(rand, MIXED.length, 1 + Math.floor(rand() * 60));
    const { output, tap } = relayAt(MIXED, cuts);
    assert.ok(output.equals(MIXED), `seed ${seed}`);
    // The counters do not depend on where the chunks were cut.
    const snap = tap.snapshot();
    assert.deepEqual(
      { i: snap.inputTokens, o: snap.outputTokens, max: snap.maxTurnInputTokens, m: snap.model, w: snap.docWrites, s: snap.stopReason, img: snap.images, im: snap.imageModel, ch: snap.documentChanged },
      { i: 3300, o: 85, max: 2100, m: 'm2', w: 1, s: 'done', img: 2, im: 'img-1', ch: true },
      `seed ${seed}`,
    );
    assert.equal(tap.turnCount(), 2, `seed ${seed}`);
    assert.equal(tap.finalAssistantText(), `${THAI}${EMOJI}`, `seed ${seed}`);
  }
});

test('every single-byte cut and every 1/2/3-byte chunk size: identical output', () => {
  for (let i = 1; i < MIXED.length; i++) {
    assert.ok(relayAt(MIXED, [i]).output.equals(MIXED), `cut at ${i}`);
  }
  for (const size of [1, 2, 3]) {
    const cuts = [];
    for (let i = size; i < MIXED.length; i += size) cuts.push(i);
    assert.ok(relayAt(MIXED, cuts).output.equals(MIXED), `size ${size}`);
  }
});

test('CRLF line endings pass through byte for byte, and a re-worded error keeps its CRLF', () => {
  const crlf = Buffer.from(MIXED.toString('utf8').replace(/\n/g, '\r\n'), 'utf8');
  for (let seed = 1; seed <= 50; seed++) {
    const rand = rng(seed);
    assert.ok(relayAt(crlf, randomCuts(rand, crlf.length, 20)).output.equals(crlf), `seed ${seed}`);
  }
  const withErr = Buffer.from(
    `data: {"type":"text_delta","textDelta":"a"}\r\n\r\ndata: ${JSON.stringify({ type: 'error', code: 'max_turns', error: 'max turns exceeded (12)' })}\r\n\r\n: ping\r\n\r\n`, 'utf8');
  const out = quiet(() => relayAt(withErr, [5, 60, 61, 90])).output.toString('utf8');
  const lines = out.split('\r\n');
  assert.equal(lines.length, withErr.toString('utf8').split('\r\n').length, 'same line structure');
  assert.ok(!/\r(?!\n)/.test(out) && !/(^|[^\r])\n/.test(out), 'no bare CR or LF introduced');
  assert.equal(JSON.parse(lines[2].slice(6)).error, clientPresenter.ENGINE_EVENT_COPY.max_turns);
  assert.equal(lines[0], 'data: {"type":"text_delta","textDelta":"a"}');
  assert.equal(lines[4], ': ping');
});

test('property: with an error event in the stream, every other line keeps its bytes and the raw text never leaves', () => {
  const RAW = 'EditTool failed: old_string and new_string must differ';
  const input = Buffer.from([
    ': ping\n\n',
    ev({ type: 'text_delta', textDelta: THAI }),
    ev({ type: 'document_diff', documentContent: EMOJI }),
    ev({ type: 'error', code: 'repeated_tool_failure', error: RAW, detail: 'panic: runtime error' }),
    ev({ type: 'text_delta', textDelta: EMOJI }),
    ': ping\n\n',
  ].join(''), 'utf8');
  const inLines = input.toString('utf8').split('\n');
  quiet(() => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = rng(seed);
      const tap = aiController.makeUsageTap();
      const cuts = [...randomCuts(rand, input.length, 1 + Math.floor(rand() * 40)), input.length];
      let prev = 0;
      const parts = [];
      for (const c of cuts) {
        if (c <= prev) continue;
        parts.push(tap.addChunk(Buffer.from(input.subarray(prev, c))));
        prev = c;
        assert.ok(!Buffer.concat(parts).toString('utf8').includes('old_string'), `seed ${seed}: raw text out by byte ${c}`);
      }
      parts.push(tap.flush());
      const outLines = Buffer.concat(parts).toString('utf8').split('\n');
      assert.equal(outLines.length, inLines.length, `seed ${seed}`);
      inLines.forEach((l, i) => {
        if (l.includes('"type":"error"')) {
          const shown = JSON.parse(outLines[i].slice(6));
          assert.equal(shown.error, clientPresenter.ENGINE_EVENT_COPY.repeated_tool_failure);
          assert.equal(shown.code, 'repeated_tool_failure');
          assert.equal('detail' in shown, false);
        } else {
          assert.equal(outLines[i], l, `seed ${seed} line ${i}`);
        }
      });
      assert.equal(tap.snapshot().stopReason, 'repeated_tool_failure');
      assert.equal(tap.snapshot().docWrites, 1);
    }
  });
});

test('latency: a complete line leaves in the call that completes it; a heartbeat is never held back', () => {
  const tap = aiController.makeUsageTap();
  // Heartbeat alone in a chunk.
  assert.equal(tap.addChunk(Buffer.from(': ping\n\n')).toString(), ': ping\n\n');
  // A data line whose blank separator line has not arrived yet still leaves.
  const line = 'data: {"type":"text_delta","textDelta":"hi"}\n';
  assert.equal(tap.addChunk(Buffer.from(line)).toString(), line);
  assert.equal(tap.addChunk(Buffer.from('\n')).toString(), '\n');
  // Complete lines in front of a partial one leave; only the partial waits.
  const a = tap.addChunk(Buffer.from(': ping\n\ndata: {"type":"text_del'));
  assert.equal(a.toString(), ': ping\n\n');
  // An event split across four chunks: nothing until its newline, then all of it.
  assert.equal(tap.addChunk(Buffer.from('ta","textD')).length, 0);
  assert.equal(tap.addChunk(Buffer.from('elta":"สวัส')).length, 0);
  const b = tap.addChunk(Buffer.from('ดี"}\n\n: ping\n'));
  assert.equal(b.toString(), 'data: {"type":"text_delta","textDelta":"สวัสดี"}\n\n: ping\n');
  assert.equal(tap.flush().length, 0);
  assert.equal(tap.finalAssistantText(), 'hiสวัสดี');
});

test('a 500 KB document_diff in one line: identical bytes, counted once, in 64 KB and in 1 KB chunks', () => {
  const doc = (`## ${THAI}\n\n${EMOJI} ` + 'lorem ipsum dolor sit amet '.repeat(40) + '\n\n').repeat(450);
  const big = Buffer.from(ev({ type: 'text_delta', textDelta: 'before' }) + ev({ type: 'document_diff', documentContent: doc }) + ev({ type: 'complete', completion: { stopReason: 'done', documentChanged: true } }), 'utf8');
  assert.ok(big.length > 500 * 1024, `fixture is ${big.length} bytes`);
  for (const size of [64 * 1024, 1024, 4099]) {
    const cuts = [];
    for (let i = size; i < big.length; i += size) cuts.push(i);
    const t0 = Date.now();
    const { output, tap } = relayAt(big, cuts);
    assert.ok(output.equals(big), `size ${size}`);
    assert.equal(tap.snapshot().docWrites, 1);
    assert.equal(tap.lastDocumentContent(), doc);
    assert.equal(tap.snapshot().stopReason, 'done');
    assert.ok(Date.now() - t0 < 3000, `size ${size} took ${Date.now() - t0}ms`);
  }
});

test('memory bound: a line that never ends is not held without limit, and the stream recovers after its newline', () => {
  const tap = aiController.makeUsageTap();
  const chunk = Buffer.alloc(1024 * 1024, 0x61); // 1 MB of "a", no newline
  let out = 0;
  let fed = 0;
  quiet(() => {
    for (let i = 0; i < 12; i++) { out += tap.addChunk(chunk).length; fed += chunk.length; }
  });
  assert.ok(fed - out <= 8 * 1024 * 1024, `held ${fed - out} bytes`);
  assert.equal(out, fed, 'past the bound the line is forwarded as it arrives');
  // The end of the long line, then a normal event: parsed and forwarded again.
  const tail = quiet(() => tap.addChunk(Buffer.from('zz\ndata: {"type":"document_diff"}\n\n')));
  assert.equal(tail.toString(), 'zz\ndata: {"type":"document_diff"}\n\n');
  assert.equal(tap.snapshot().docWrites, 1);
  assert.equal(tap.flush().length, 0);
});

test('stream end: an error event that only lacks its newline is still re-worded; a cut-off one is dropped; other tails pass', () => {
  const RAW = 'autonomous agent cannot run while session is in plan mode';
  quiet(() => {
    // Whole error event, no trailing newline (engine died right after writing it).
    const t1 = aiController.makeUsageTap();
    assert.equal(t1.addChunk(Buffer.from(`data: ${JSON.stringify({ type: 'error', error: RAW })}`)).length, 0);
    const f1 = t1.flush().toString('utf8');
    assert.ok(!f1.includes('autonomous agent'), f1);
    assert.match(JSON.parse(f1.slice(6)).error, /^Something went wrong on our side\./);
    assert.equal(t1.flush().length, 0);

    // Cut-off error event: cannot be re-worded, no client can parse it.
    const t2 = aiController.makeUsageTap();
    t2.addChunk(Buffer.from(`data: {"type":"error","error":"${RAW.slice(0, 30)}`));
    assert.equal(t2.flush().length, 0);

    // A cut-off delta and a comment are not error text: delivered as they are.
    const t3 = aiController.makeUsageTap();
    t3.addChunk(Buffer.from('data: {"type":"text_delta","textDelta":"hal'));
    assert.equal(t3.flush().toString(), 'data: {"type":"text_delta","textDelta":"hal');
    const t4 = aiController.makeUsageTap();
    t4.addChunk(Buffer.from(': ping'));
    assert.equal(t4.flush().toString(), ': ping');

    // A whole non-error event without its newline: its own bytes.
    const t5 = aiController.makeUsageTap();
    const whole = `data: ${JSON.stringify({ type: 'text_delta', textDelta: THAI })}`;
    t5.addChunk(Buffer.from(whole));
    assert.ok(t5.flush().equals(Buffer.from(whole)));
  });
});

test('a held partial line is the tap\'s own copy (the caller may reuse its buffer afterwards)', () => {
  const tap = aiController.makeUsageTap();
  const src = Buffer.from('data: {"type":"text_delta","textDelta":"keep"}\n\ndata: {"type":"te');
  const out = Buffer.from(tap.addChunk(src));
  src.fill(0x58); // the caller overwrites its buffer afterwards
  assert.equal(out.toString(), 'data: {"type":"text_delta","textDelta":"keep"}\n\n');
  assert.equal(tap.addChunk(Buffer.from('xt_delta","textDelta":"me"}\n')).toString(), 'data: {"type":"text_delta","textDelta":"me"}\n');
  assert.equal(tap.finalAssistantText(), 'keepme');
});
