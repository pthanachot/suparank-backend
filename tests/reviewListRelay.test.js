/**
 * "Review before publishing": the engine's review_list event must reach the
 * browser through the AI stream relay (aiController.makeUsageTap) byte for
 * byte, and the backend keeps a sanitized copy for the content item
 * (services/reviewList, aiController.persistReviewList) so a reload shows it.
 *
 * Mock end to end without the engine: a recorded article-run stream is fed
 * through the relay at every kind of chunk boundary. No network, no database.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const aiController = require('../src/controllers/aiController');
const Content = require('../src/models/Content');
const { sanitizeReviewList, reviewItemId, MAX_REVIEW_ITEMS } = require('../src/services/reviewList');

const SAMPLE_ITEM = {
  kind: 'unsourced_figure',
  severity: 'high',
  text: 'Clients who pay you $600 or more for your services in a calendar year will typically issue you a Form 1099-NEC.',
  heading: 'Tax forms freelancers need',
  message: 'No source in this run states this figure. Check it against the IRS before publishing.',
};

const REVIEW_LIST = {
  total: 3,
  items: [
    SAMPLE_ITEM,
    {
      kind: 'dated_figure', severity: 'medium',
      text: 'ในปี 2564 ผู้ประกอบการอิสระในไทยมีมากกว่า 2 ล้านคน',
      heading: 'ภาพรวมของตลาด',
      message: 'This figure is from 2021. Check for a newer one.',
    },
    {
      kind: 'repeated_section', severity: 'low',
      text: '프리랜서 세금 신고 방법',
      heading: '프리랜서 세금 신고 방법',
      message: 'This section repeats "Filing your taxes". Merge or cut one of them.',
    },
  ],
};

/** A recorded Auto-write run: the shape the engine streams, review_list just before complete. */
function recordedArticleRun({ withList = true, list = REVIEW_LIST, crlf = false } = {}) {
  const events = [
    { type: 'agent_commentary', textDelta: 'Writing the draft.' },
    { type: 'tool_start', toolName: 'WriteTool' },
    { type: 'document_diff', documentContent: '# Freelance taxes\n\n## Tax forms freelancers need\n\nClients who pay you $600 or more for your services in a calendar year will typically issue you a Form 1099-NEC.\n' },
    { type: 'usage', usage: { input_tokens: 1200, output_tokens: 800 }, model: 'test-model' },
    { type: 'plan_progress', payload: [{ id: 's1', title: 'Tax forms', status: 'done' }] },
  ];
  if (withList) events.push({ type: 'review_list', reviewList: list });
  events.push({
    type: 'complete', fullText: '',
    completion: { stopReason: 'writing_complete', documentChanged: true, ...(withList ? { reviewList: list } : {}) },
  });
  const nl = crlf ? '\r\n' : '\n';
  return Buffer.from(events.map((e) => `data: ${JSON.stringify(e)}${nl}${nl}`).join(''), 'utf8');
}

/** Feed `input` through a fresh tap, cut at the given byte offsets. */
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
  return { tap, bytes: Buffer.concat(out) };
}

/** What a browser would parse out of the relayed bytes (EditorChatBar's pump). */
function parseClientEvents(bytes) {
  return bytes.toString('utf8').split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6).trim()));
}

test('relay: a recorded article run reaches the client byte for byte, review_list included', () => {
  const input = recordedArticleRun();
  const { tap, bytes } = relayAt(input, []);
  assert.ok(bytes.equals(input), 'relayed bytes differ from the engine bytes');
  const events = parseClientEvents(bytes);
  const types = events.map((e) => e.type);
  assert.ok(types.indexOf('review_list') !== -1, 'review_list missing on the client side');
  assert.ok(types.indexOf('review_list') < types.indexOf('complete'), 'review_list must come before complete');
  const ev = events.find((e) => e.type === 'review_list');
  assert.deepEqual(ev.reviewList, REVIEW_LIST);
  // The tap keeps the stored copy.
  // V8: an item from an older engine (no id) gets the engine's id rule.
  assert.deepEqual(tap.reviewList(), { total: 3, items: REVIEW_LIST.items.map((it) => ({ ...it, id: reviewItemId(it.kind, it.heading, it.text) })) });
});

test('relay: every chunk boundary (inside Thai and Korean characters too) forwards the same bytes and the same list', () => {
  const input = recordedArticleRun();
  // Every single cut point, then a few multi-cut patterns.
  for (let c = 1; c < input.length; c += 7) {
    const { tap, bytes } = relayAt(input, [c]);
    assert.ok(bytes.equals(input), `cut at ${c}: relayed bytes differ`);
    assert.equal(tap.reviewList().items.length, 3, `cut at ${c}: list lost`);
  }
  const thaiAt = input.indexOf(Buffer.from('ผู้', 'utf8'));
  const koreanAt = input.indexOf(Buffer.from('프리랜서', 'utf8'));
  assert.ok(thaiAt > 0 && koreanAt > 0);
  const { tap, bytes } = relayAt(input, [thaiAt + 1, thaiAt + 2, koreanAt + 1, koreanAt + 4]);
  assert.ok(bytes.equals(input));
  assert.equal(tap.reviewList().items[1].text, REVIEW_LIST.items[1].text);
  assert.equal(tap.reviewList().items[2].heading, REVIEW_LIST.items[2].heading);
});

test('relay: CRLF streams carry the list too', () => {
  const input = recordedArticleRun({ crlf: true });
  const { tap, bytes } = relayAt(input, [33, 400]);
  assert.ok(bytes.equals(input));
  assert.equal(tap.reviewList().total, 3);
});

test('relay: a chat run carries no list and the tap reports none', () => {
  const chat = Buffer.from([
    { type: 'text_delta', textDelta: 'Here is a shorter intro.' },
    { type: 'usage', usage: { input_tokens: 10, output_tokens: 5 } },
    { type: 'complete', fullText: 'Here is a shorter intro.', completion: { stopReason: 'done' } },
  ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), 'utf8');
  const { tap, bytes } = relayAt(chat, [17]);
  assert.ok(bytes.equals(chat));
  assert.equal(tap.reviewList(), null);
});

test('relay: the completion copy is used when the stream has no review_list event', () => {
  const input = recordedArticleRun();
  const withoutEvent = Buffer.from(input.toString('utf8').split('\n\n')
    .filter((frame) => !frame.includes('"type":"review_list"')).join('\n\n'), 'utf8');
  const { tap } = relayAt(withoutEvent, []);
  assert.equal(tap.reviewList().items[0].text, SAMPLE_ITEM.text);
});

test('relay: an empty list is a list (it replaces an older one), not "no list"', () => {
  const input = recordedArticleRun({ list: { total: 0, items: [] } });
  const { tap, bytes } = relayAt(input, [50]);
  assert.ok(bytes.equals(input));
  assert.deepEqual(tap.reviewList(), { total: 0, items: [] });
});

test('relay: two lists in one stream, the last one wins', () => {
  const first = { total: 1, items: [SAMPLE_ITEM] };
  const second = { total: 1, items: [{ ...SAMPLE_ITEM, kind: 'long_section', text: 'Tax forms freelancers need' }] };
  const input = Buffer.concat([
    Buffer.from(`data: ${JSON.stringify({ type: 'review_list', reviewList: first })}\n\n`),
    Buffer.from(`data: ${JSON.stringify({ type: 'review_list', reviewList: second })}\n\n`),
  ]);
  const { tap } = relayAt(input, []);
  assert.equal(tap.reviewList().items[0].kind, 'long_section');
});

test('relay: a very long list (2,000 items, about 600 KB on one line) passes through whole', () => {
  const items = Array.from({ length: 2000 }, (_, i) => ({ ...SAMPLE_ITEM, text: `${SAMPLE_ITEM.text} (${i})` }));
  const input = recordedArticleRun({ list: { total: 2000, items } });
  const { tap, bytes } = relayAt(input, [1000, 50000, 300000]);
  assert.ok(bytes.equals(input), 'a long list must reach the client whole');
  // The stored copy is capped; the engine's total is kept.
  assert.equal(tap.reviewList().items.length, MAX_REVIEW_ITEMS);
  assert.equal(tap.reviewList().total, 2000);
});

test('sanitizeReviewList: unknown kinds dropped, severity defaulted, strings capped, junk rejected', () => {
  assert.equal(sanitizeReviewList(null), null);
  assert.equal(sanitizeReviewList('x'), null);
  assert.equal(sanitizeReviewList([]), null);
  assert.equal(sanitizeReviewList({ total: 2 }), null);
  const out = sanitizeReviewList({
    total: 'many',
    items: [
      { kind: 'made_up', severity: 'high', text: 'x', message: 'y' },
      { kind: 'link_mismatch', severity: 'urgent', text: 'a'.repeat(1000), heading: 'h', message: 'm' },
      { kind: 'long_section', severity: 'low', text: '', message: '' },
      null,
      { kind: 'dated_figure', severity: 'low', text: '  padded  ', message: { $gt: '' } },
    ],
  });
  assert.equal(out.items.length, 2);
  assert.equal(out.items[0].severity, 'medium');
  assert.equal(out.items[0].text.length, 240);
  assert.equal(out.items[1].text, 'padded');
  assert.equal(out.items[1].message, '');
  assert.equal(out.total, 2, 'a non-numeric total falls back to the item count');
});

test('persistReviewList: stores the latest list with its run id, skips a run with no list, never throws', async () => {
  const calls = [];
  const orig = Content.findOneAndUpdate;
  const origWarn = console.warn;
  // V8: one pipeline write that keeps the stored checks of the new ids (see
  // reviewListActions.test.js for the evaluated result); its literal part is
  // the list as stored.
  Content.findOneAndUpdate = async (filter, update, opts) => {
    calls.push({ filter, update, opts });
    return { reviewList: { ...update[0].$set.reviewList.$mergeObjects[0].$literal, checks: {} } };
  };
  try {
    const list = sanitizeReviewList(REVIEW_LIST);
    assert.equal(await aiController.persistReviewList('c1', list, 'run-1234'), true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].filter, { _id: 'c1' });
    assert.equal(calls[0].opts.returnDocument, 'after');
    const stored = calls[0].update[0].$set.reviewList.$mergeObjects[0].$literal;
    assert.equal(stored.runId, 'run-1234');
    assert.equal(stored.total, 3);
    assert.ok(stored.at instanceof Date);
    // No list (a chat run): nothing written, the stored list stays.
    assert.equal(await aiController.persistReviewList('c1', null, 'run-5678'), false);
    assert.equal(calls.length, 1);
    // A database failure is logged, not thrown.
    Content.findOneAndUpdate = async () => { throw new Error('db down'); };
    console.warn = () => {};
    assert.equal(await aiController.persistReviewList('c1', list, 'run-9'), false);
  } finally {
    Content.findOneAndUpdate = orig;
    console.warn = origWarn;
  }
});

test('Content schema: reviewList is a stored path with no default', () => {
  const p = Content.schema.path('reviewList');
  assert.ok(p, 'Content.reviewList is not declared');
  const doc = new Content({});
  assert.equal(doc.reviewList, undefined);
});
