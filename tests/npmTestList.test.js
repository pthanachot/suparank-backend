'use strict';
/**
 * p9 review M1: a lost space made one npm test entry read
 * "tests/threadReplyR5.test.jstests/draftRunEngineParams.test.js". node --test
 * treats each argument as a pattern and skips one that matches nothing, with
 * no error, so both suites silently left `npm test`. Every entry of the list
 * must be exactly one existing test file, listed once.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('every npm test entry is one existing test file, listed once', () => {
  const parts = require('../package.json').scripts.test.split(/\s+/);
  assert.deepStrictEqual(parts.slice(0, 2), ['node', '--test']);
  const entries = parts.slice(2);
  assert.ok(entries.length > 100, 'the list is the full suite');
  const seen = new Set();
  for (const entry of entries) {
    assert.match(entry, /^tests\/[\w./-]+\.test\.js$/, `not one test file: ${entry}`);
    assert.doesNotMatch(entry, /\.test\.js./, `two entries glued together: ${entry}`);
    assert.ok(fs.existsSync(path.join(__dirname, '..', entry)), `no such file: ${entry}`);
    assert.ok(!seen.has(entry), `listed twice: ${entry}`);
    seen.add(entry);
  }
  for (const mine of ['tests/threadReplyR5.test.js', 'tests/threadReplyR5Handler.test.js', 'tests/draftRunEngineParams.test.js', 'tests/npmTestList.test.js', 'tests/refusalReasonsTwin.test.js']) {
    assert.ok(seen.has(mine), `${mine} must run under npm test`);
  }
});
