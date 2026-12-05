'use strict';
// QA R11 (retest sections 3, 4 and 7): "Keyword lookups went from 26 to 32
// during editor-only work". The investigation found that only two requests
// count a lookup, and both come from the Keyword Research page:
//   - POST /:ws/keywords/search  (an explicit search; served free when a
//     same-workspace duplicate is in flight or the result has no data)
//   - GET  /:ws/keywords/detail  (opening a keyword's search results by a
//     click, only when they are fetched fresh; cached and URL-restored
//     details are free)
// No Content Editor, wizard, AI chat or engine path calls either. These
// guards keep it that way: a new route or service that counts the lookup
// counter, or an engine that calls the keyword API, fails here first.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
const SIBLINGS = path.join(__dirname, '..', '..');

function walk(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, exts, out);
    else if (exts.some((e) => entry.name.endsWith(e))) out.push(full);
  }
  return out;
}

const rel = (f) => path.relative(path.join(__dirname, '..'), f);

describe('QA R11: which calls count a keyword lookup', () => {
  it('only the Keyword Research search and detail routes gate on the lookup counter', () => {
    const gated = [];
    for (const file of walk(path.join(SRC, 'routes'), ['.js'])) {
      fs.readFileSync(file, 'utf8').split('\n').forEach((line) => {
        if (/rq\(\s*'keywordSearches'|requireQuota\(\s*'keywordSearches'/.test(line)) {
          const m = line.match(/router\.(get|post|put|patch|delete)\('([^']+)'/);
          gated.push(`${rel(file)} ${m ? `${m[1].toUpperCase()} ${m[2]}` : line.trim()}`);
        }
      });
    }
    assert.deepEqual(gated.sort(), [
      'src/routes/keywordRoutes.js GET /:workspaceNumber/keywords/detail',
      'src/routes/keywordRoutes.js POST /:workspaceNumber/keywords/search',
    ]);
  });

  it('no service or controller counts the lookup counter by name outside the keyword controller', () => {
    const offenders = [];
    for (const file of walk(SRC, ['.js'])) {
      if (file.endsWith(path.join('controllers', 'keywordController.js'))) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (/(increment|reserveQuota|incrementQuota)\([^)]*'keywordSearches'/.test(text)
        || /counterKey:\s*'keywordSearches'/.test(text)) {
        offenders.push(rel(file));
      }
    }
    assert.deepEqual(offenders, []);
  });

  it('the keyword controller counts a lookup in exactly two places: the search reservation and a fresh detail', () => {
    const text = fs.readFileSync(path.join(SRC, 'controllers', 'keywordController.js'), 'utf8');
    assert.equal((text.match(/tierService\.reserveQuota\(/g) || []).length, 1);
    assert.equal((text.match(/tierService\.incrementQuota\(/g) || []).length, 1);
  });

  for (const engine of ['writing-engine', 'engine']) {
    const root = path.join(SIBLINGS, engine);
    it(`the ${engine} never calls the workspace keyword API`, { skip: !fs.existsSync(root) }, () => {
      const offenders = walk(root, ['.go'])
        .filter((f) => !f.endsWith('_test.go'))
        .filter((f) => /\/keywords\/(search|detail|cached)/.test(fs.readFileSync(f, 'utf8')))
        .map((f) => path.relative(root, f));
      assert.deepEqual(offenders, []);
    });
  }
});
