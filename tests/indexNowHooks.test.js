/**
 * IndexNow trigger hooks (ints/SPEC.md decision 11; group BE-INDEXNOW).
 *
 *  (a) contentController.updateContent hands a published URL to
 *      indexNowService.onContentPublished when the URL is set / changed or an
 *      article that has one is marked published / done; never otherwise, and
 *      a failing hook never fails the save.
 *  (b) sitemapCrawlerService hands new pages and pages whose lastmod moved
 *      forward to indexNowService.onSitemapChanges (live HTML only, new
 *      first, at most 1,000).
 *
 * Content model and indexNowService are stubbed; no DB, no network.
 *
 *   node --test tests/indexNowHooks.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const contentController = require('../src/controllers/contentController');
const Content = require('../src/models/Content');
const imageStorage = require('../src/services/imageStorage');
const indexNowService = require('../src/services/indexNowService');
const crawler = require('../src/services/sitemapCrawlerService');

const tick = () => new Promise((r) => setImmediate(r));

function doc(fields) {
  return { ...fields, toObject() { const { toObject, ...rest } = this; return { ...rest }; } };
}

/** PUT /content/9 through the real handler with a stubbed Content model. */
async function put(body, stored = {}) {
  const saved = [[Content, 'findOneAndUpdate', Content.findOneAndUpdate], [Content, 'findOne', Content.findOne], [imageStorage, 'isEnabled', imageStorage.isEnabled]];
  imageStorage.isEnabled = () => false;
  Content.findOneAndUpdate = async (filter, update) => doc({
    _id: 'c1', contentNumber: 9, title: 't', status: 'draft', publishedUrl: '', ...stored, ...(update.$set || {}),
    revision: 1, favoritedBy: [], analysisStatus: 'idle',
  });
  Content.findOne = async () => doc({ _id: 'c1', contentNumber: 9, title: 't', status: 'draft', revision: 1, ...stored });
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, set() { return this; } };
  try {
    await contentController.updateContent({ workspace: { _id: '64b000000000000000000001' }, params: { contentNumber: '9' }, body, user: { userId: 'u1' } }, res);
  } finally {
    for (const [o, k, v] of saved) o[k] = v;
  }
  return res;
}

async function withHook(fn) {
  const real = indexNowService.onContentPublished;
  const calls = [];
  indexNowService.onContentPublished = async (args) => { calls.push(args); return { sent: 1 }; };
  try {
    await fn(calls);
  } finally {
    indexNowService.onContentPublished = real;
  }
}

test('(a) a set or changed published URL is handed to IndexNow', async () => {
  await withHook(async (calls) => {
    const r = await put({ publishedUrl: 'https://www.alpha.test/post' });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    await tick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://www.alpha.test/post');
    assert.equal(String(calls[0].workspaceId), '64b000000000000000000001');
    assert.equal(calls[0].contentId, 'c1');
  });
});

test('(a) marking an article with a published URL published or done hands it over', async () => {
  await withHook(async (calls) => {
    for (const status of ['published', 'done']) {
      const r = await put({ status }, { publishedUrl: 'https://www.alpha.test/p' });
      assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    }
    await tick();
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => c.url === 'https://www.alpha.test/p'));
  });
});

test('(a) no hand-off for other saves, a cleared URL, or a draft status', async () => {
  await withHook(async (calls) => {
    await put({ title: 'New title' }, { publishedUrl: 'https://www.alpha.test/p' });
    await put({ status: 'draft' }, { publishedUrl: 'https://www.alpha.test/p' });
    await put({ publishedUrl: '' });
    await put({ status: 'done' }); // no URL stored
    await put({ score: 50 }, { publishedUrl: 'https://www.alpha.test/p' });
    await tick();
    assert.equal(calls.length, 0);
  });
});

test('(a) a failing or throwing hook never fails the save', async () => {
  const real = indexNowService.onContentPublished;
  try {
    indexNowService.onContentPublished = async () => { throw new Error('boom'); };
    const r1 = await put({ publishedUrl: 'https://www.alpha.test/a' });
    assert.equal(r1.statusCode, 200);
    indexNowService.onContentPublished = () => { throw new Error('sync boom'); };
    const r2 = await put({ publishedUrl: 'https://www.alpha.test/b' });
    assert.equal(r2.statusCode, 200);
    assert.ok(r2.body && r2.body.content);
  } finally {
    indexNowService.onContentPublished = real;
  }
});

// ─── (b) sitemap crawler ───────────────────────────────────────────────────

const { notifyIndexNow, lastmodMovedForward } = crawler._internals;
const keyOf = (u) => u.replace(/\/$/, '');

async function withSitemapHook(fn) {
  const real = indexNowService.onSitemapChanges;
  // The crawler first asks (cheaply) whether any site of the workspace has
  // sitemap auto-submit on; say yes here so the hand-off itself is tested.
  const IndexNowConfig = require('../src/models/IndexNowConfig');
  const realExists = IndexNowConfig.exists;
  IndexNowConfig.exists = () => Promise.resolve({ _id: 'cfg' });
  const calls = [];
  indexNowService.onSitemapChanges = async (args) => { calls.push(args); return []; };
  try {
    await fn(calls);
  } finally {
    indexNowService.onSitemapChanges = real;
    IndexNowConfig.exists = realExists;
  }
}

test('(b) lastmodMovedForward compares moments, not strings', () => {
  assert.equal(lastmodMovedForward('2026-12-02', '2026-12-01'), true);
  assert.equal(lastmodMovedForward('2026-12-01T10:00:00+02:00', '2026-12-01T09:00:00Z'), false);
  assert.equal(lastmodMovedForward('2026-12-01', '2026-12-01'), false);
  assert.equal(lastmodMovedForward('2026-12-02', null), false);
  assert.equal(lastmodMovedForward(null, '2026-12-01'), false);
  assert.equal(lastmodMovedForward('garbage', '2026-12-01'), false);
});

test('(b) new and changed live pages go to IndexNow; redirects, errors, noindex and unchanged do not', async () => {
  await withSitemapHook(async (calls) => {
    const sitemap = { _id: 'sm1', workspaceId: 'ws1' };
    const previous = [
      { url: 'https://a.test/old', lastmod: '2026-11-01' },
      { url: 'https://a.test/same', lastmod: '2026-11-01' },
      { url: 'https://a.test/nolastmod', lastmod: null },
    ];
    const pages = [
      { url: 'https://a.test/new', diffStatus: 'new', fetchStatus: 'ok' },
      { url: 'https://a.test/new-redirect', diffStatus: 'new', fetchStatus: 'redirect' },
      { url: 'https://a.test/new-404', diffStatus: 'new', fetchStatus: 'error' },
      { url: 'https://a.test/new-noindex', diffStatus: 'new', fetchStatus: 'ok', noindex: true },
      { url: 'https://a.test/old/', diffStatus: 'unchanged', fetchStatus: 'ok', lastmod: '2026-12-01' },
      { url: 'https://a.test/same', diffStatus: 'unchanged', fetchStatus: 'ok', lastmod: '2026-11-01' },
      { url: 'https://a.test/nolastmod', diffStatus: 'unchanged', fetchStatus: 'ok', lastmod: '2026-12-01' },
      { url: 'https://a.test/gone', diffStatus: 'removed', fetchStatus: null },
    ];
    notifyIndexNow(sitemap, pages, previous, keyOf);
    await tick();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      workspaceId: 'ws1', sitemapId: 'sm1',
      newUrls: ['https://a.test/new'],
      changedUrls: ['https://a.test/old/'],
    });
  });
});

test('(b) at most 1,000 URLs per crawl, new first; nothing to send means no call; a throwing hook is contained', async () => {
  await withSitemapHook(async (calls) => {
    const pages = [
      ...Array.from({ length: 900 }, (_, i) => ({ url: `https://a.test/n${i}`, diffStatus: 'new', fetchStatus: 'ok' })),
      ...Array.from({ length: 300 }, (_, i) => ({ url: `https://a.test/c${i}`, diffStatus: 'unchanged', fetchStatus: 'ok', lastmod: '2026-12-02' })),
    ];
    const previous = Array.from({ length: 300 }, (_, i) => ({ url: `https://a.test/c${i}`, lastmod: '2026-12-01' }));
    notifyIndexNow({ _id: 's', workspaceId: 'w' }, pages, previous, keyOf);
    notifyIndexNow({ _id: 's', workspaceId: 'w' }, [{ url: 'https://a.test/x', diffStatus: 'unchanged', fetchStatus: 'ok' }], [], keyOf);
    await tick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].newUrls.length, 900);
    assert.equal(calls[0].changedUrls.length, 100);
  });
  const real = indexNowService.onSitemapChanges;
  try {
    indexNowService.onSitemapChanges = () => { throw new Error('sync boom'); };
    assert.doesNotThrow(() => notifyIndexNow({ _id: 's', workspaceId: 'w' }, [{ url: 'https://a.test/n', diffStatus: 'new', fetchStatus: 'ok' }], [], keyOf));
  } finally {
    indexNowService.onSitemapChanges = real;
  }
});

test('(b) runCrawl calls the hand-off only after a comparable, unblocked crawl', () => {
  const src = require('fs').readFileSync(require.resolve('../src/services/sitemapCrawlerService'), 'utf8');
  assert.match(src, /if \(!crawlBlocked && prevComparable\) \{/);
  // F3 (round 2): "new" counts as new only when both crawls reached the same pages.
  assert.match(src, /notifyIndexNow\(sitemap, crawlPages, previousPages, keyOf, \{ newIsNew: sameReach, prevCrawledAt: prevRun\.crawledAt \|\| null \}\);/);
});
