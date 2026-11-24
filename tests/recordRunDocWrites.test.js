/**
 * W2-b review fix (1b): the doc-write marker must bind to the run's OWN
 * session. A concurrent setup on the same content REPLACES the session-map
 * entry with a newer session; an orphaned older run finishing later must
 * LOSE its record (safe — next setup re-pushes the document) rather than
 * clobber the live session's marker back to 0 and re-arm a document-push
 * skip while that session's engine copy is ahead of the last-pushed state.
 */
const test = require('node:test');
const assert = require('node:assert');

process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-key';
const { contentSessionMap, rememberSession, recordRunDocWrites, shouldSkipDocumentPush } =
  require('../src/controllers/aiController');

// The document-push skip: the hash says what the BACKEND last pushed, the
// marker says whether the ENGINE copy still equals it.
test('skip only when the hash matches AND the last run wrote nothing engine-side', () => {
  assert.strictEqual(shouldSkipDocumentPush({ lastPushedHash: 'h1', hash: 'h1', lastRunDocWrites: 0 }), true);
  assert.strictEqual(shouldSkipDocumentPush({ lastPushedHash: 'h1', hash: 'h2', lastRunDocWrites: 0 }), false);
});

test('a declined removal (engine wrote, editor kept the original) re-pushes', () => {
  // The editor's document is unchanged, so its hash still matches the last
  // push, but the engine session holds the shrunken document.
  assert.strictEqual(shouldSkipDocumentPush({ lastPushedHash: 'h1', hash: 'h1', lastRunDocWrites: 2 }), false);
});

test('in-flight, reverted, errored (-1) and unrecorded runs re-push', () => {
  assert.strictEqual(shouldSkipDocumentPush({ lastPushedHash: 'h1', hash: 'h1', lastRunDocWrites: -1 }), false);
  assert.strictEqual(shouldSkipDocumentPush({ lastPushedHash: 'h1', hash: 'h1', lastRunDocWrites: undefined }), false);
  assert.strictEqual(shouldSkipDocumentPush({ lastPushedHash: undefined, hash: 'h1', lastRunDocWrites: 0 }), false);
  assert.strictEqual(shouldSkipDocumentPush(), false);
});

test('declined run end to end on the session entry: the marker blocks the skip', () => {
  contentSessionMap.clear();
  rememberSession('content-1', 'session-A');
  const entry = contentSessionMap.get('content-1');
  entry.pushHashes = { document: 'h1' };
  recordRunDocWrites('content-1', 'session-A', -1); // run start
  recordRunDocWrites('content-1', 'session-A', 3);  // run end: engine wrote 3 times
  assert.strictEqual(shouldSkipDocumentPush({
    lastPushedHash: entry.pushHashes.document, hash: 'h1', lastRunDocWrites: entry.lastRunDocWrites,
  }), false);
});

test.beforeEach(() => contentSessionMap.clear());

test('records docWrites when the sessionId matches the live entry', () => {
  rememberSession('content-1', 'session-A');
  recordRunDocWrites('content-1', 'session-A', 3);
  assert.strictEqual(contentSessionMap.get('content-1').lastRunDocWrites, 3);
});

test('an orphaned run (entry replaced by a newer session) cannot clobber the marker', () => {
  rememberSession('content-1', 'session-A');
  // Concurrent setup mints session-B → entry replaced; B's run writes the doc.
  rememberSession('content-1', 'session-B');
  recordRunDocWrites('content-1', 'session-B', 5);

  // Older run on the orphaned session-A finishes later with zero writes —
  // pre-fix this overwrote lastRunDocWrites to 0 and re-armed the skip.
  recordRunDocWrites('content-1', 'session-A', 0);
  assert.strictEqual(contentSessionMap.get('content-1').lastRunDocWrites, 5);
});

test('poison marker (-1) applies under the same guard', () => {
  rememberSession('content-1', 'session-A');
  recordRunDocWrites('content-1', 'session-A', -1);
  assert.strictEqual(contentSessionMap.get('content-1').lastRunDocWrites, -1);

  recordRunDocWrites('content-1', 'session-ghost', 0);
  assert.strictEqual(contentSessionMap.get('content-1').lastRunDocWrites, -1);
});

test('no entry at all is a silent no-op (TTL-swept mid-run)', () => {
  assert.doesNotThrow(() => recordRunDocWrites('gone', 'session-A', 2));
  assert.strictEqual(contentSessionMap.has('gone'), false);
});

test('rememberSession replaces the entry — pushHashes and marker reset with it', () => {
  rememberSession('content-1', 'session-A');
  const entry = contentSessionMap.get('content-1');
  entry.pushHashes = { document: 'h1' };
  entry.lastRunDocWrites = 0;

  rememberSession('content-1', 'session-B');
  const fresh = contentSessionMap.get('content-1');
  // Fresh session ⇒ no inherited hashes (never skips) and no stale marker.
  assert.strictEqual(fresh.pushHashes, undefined);
  assert.strictEqual(fresh.lastRunDocWrites, undefined);
  assert.strictEqual(fresh.sessionId, 'session-B');
});
