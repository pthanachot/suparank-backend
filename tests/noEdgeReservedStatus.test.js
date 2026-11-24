'use strict';

// QA B35: Cloudflare replaces an origin 502/504 body with its own page, so a
// JSON reason sent on those statuses never reaches the browser. Upstream
// failures answer 503 instead. This scan keeps new 502/504 answers out of
// backend/src. The allowlist is the set left on purpose; shrink it, never
// grow it without a reason written next to the entry.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');

// file (relative to src) -> how many literal 502/504 answers it may keep.
const ALLOWED = {
  // Inline edit: the client falls back to the chat path on any non-OK answer
  // and never reads the body; owned by the inline-edit work.
  // Skills proxy: admin/internal tooling, `detail` is read by operators.
  'controllers/aiController.js': 2,
  // Service-to-service route called by the writing engine, not a browser.
  'routes/internalSkillsRoutes.js': 1,
};

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

// res.status(502) / .status(504), and ternaries that end in a 502/504 status.
const PATTERN = /\.status\(\s*(?:[^()]*[?:]\s*)?50[24]\s*\)/g;

test('no backend handler answers 502 or 504 outside the allowlist', () => {
  const found = {};
  for (const file of walk(SRC)) {
    const n = (fs.readFileSync(file, 'utf8').match(PATTERN) || []).length;
    if (n) found[path.relative(SRC, file).split(path.sep).join('/')] = n;
  }
  for (const [file, n] of Object.entries(found)) {
    assert.ok(
      n <= (ALLOWED[file] || 0),
      `${file} answers 502/504 ${n} time(s) (allowed ${ALLOWED[file] || 0}). Use 503 with a JSON { code, message }.`,
    );
  }
});

test('the scan pattern catches the shapes that were swept', () => {
  const hit = (s) => (s.match(PATTERN) || []).length;
  assert.equal(hit("res.status(502).json({})"), 1);
  assert.equal(hit("res.status(504).json({})"), 1);
  assert.equal(hit("res.status(x.status === 400 ? 400 : 502).json({})"), 1);
  assert.equal(hit("res.status(503).json({})"), 0);
  assert.equal(hit("res.status(500).json({})"), 0);
});
