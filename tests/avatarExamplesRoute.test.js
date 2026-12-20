/**
 * The avatar examples route, end to end through the real router:
 * POST /:workspaceNumber/brand-voice/avatars/:avatarId/examples
 * with { text } or { url } (the page's useAvatars.addExample).
 *
 *  - pasted text under 60 words is refused; 60+ words is stored like a file
 *    upload (same upload record fields, archived as text, then learned);
 *  - a url goes through the SSRF-guarded reader (the page fetch is stubbed;
 *    a private address is refused by the real guard with no request);
 *  - a role without brandVoice.manage is refused before the handler runs.
 *
 * Auth, workspace resolution, the B2 archive and the writing engine are
 * stubbed. Nothing reaches a real vendor.
 *
 * Run: MONGO_TEST_URI=mongodb://127.0.0.1:27731/<db>?replicaSet=kcrs node --test tests/avatarExamplesRoute.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const mongoose = require('mongoose');
const db = require('./helpers/memoryMongo');

// The HTTP client for the local test server, kept before fetch is stubbed.
const httpFetch = globalThis.fetch;

// ── Stubs, set before the router (and its controller) load ──
const userId = new mongoose.Types.ObjectId();
const workspace = { _id: new mongoose.Types.ObjectId(), workspaceNumber: 7, name: 'WS' };
let role = 'admin';

const auth = require('../src/middleware/auth');
auth.authenticateToken = (req, _res, next) => { req.user = { userId: String(userId) }; next(); };
const permissions = require('../src/middleware/permissions');
permissions.resolveWorkspaceWithRole = (req, _res, next) => {
  req.workspace = workspace;
  req.workspaceRole = role;
  next();
};
const imageStorage = require('../src/services/imageStorage');
const archived = [];
imageStorage.uploadBuffer = async (buffer, type, key) => { archived.push({ text: buffer.toString('utf-8'), type, key }); };

const draftSource = require('../src/services/voiceDraftSource');
const Avatar = require('../src/models/Avatar');
const router = require('../src/routes/brandVoiceRoutes');
const controller = require('../src/controllers/brandVoiceController');

// The engine call that learns the style: recorded, never answered.
const engineCalls = [];
globalThis.fetch = async (url, init) => {
  engineCalls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
  return new Promise(() => {});
};

const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

let server;
let base;

test.before(async () => {
  await db.connect();
  const app = express();
  app.use(express.json());
  app.use('/api/workspaces', router);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/workspaces/7/brand-voice/avatars`;
});

test.after(async () => {
  globalThis.fetch = httpFetch;
  await new Promise((resolve) => server.close(resolve));
  await db.clear();
  await db.disconnect();
});

test.beforeEach(async () => {
  role = 'admin';
  archived.length = 0;
  engineCalls.length = 0;
  controller._test.draftFetches.clear();
  await Avatar.deleteMany({});
});

async function seedAvatar() {
  return Avatar.create({ workspace: workspace._id, createdBy: userId, name: 'Coach' });
}

async function post(avatarId, body) {
  const res = await httpFetch(`${base}/${avatarId}/examples`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('examples: pasted text under 60 words is refused and nothing is stored', async () => {
  const a = await seedAvatar();
  const r = await post(a._id, { text: words(59) });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.error, 'This text has 59 words. Add at least 60 words.');
  const after = await Avatar.findById(a._id).lean();
  assert.strictEqual(after.uploads.length, 0);
  assert.strictEqual(archived.length, 0);
  assert.strictEqual(engineCalls.length, 0);
});

test('examples: 60+ words is stored like a file upload, archived, and learned', async () => {
  const a = await seedAvatar();
  const text = words(60);
  const r = await post(a._id, { text });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  const after = await Avatar.findById(a._id).lean();
  assert.strictEqual(after.uploads.length, 1);
  const up = after.uploads[0];
  // The same record a file upload gets (originalName, b2Key, size, words,
  // status), plus the sample's kind.
  assert.strictEqual(up.originalName, 'Pasted text');
  assert.strictEqual(up.words, 60);
  assert.strictEqual(up.size, Buffer.byteLength(text, 'utf-8'));
  assert.strictEqual(up.status, 'learning');
  assert.strictEqual(up.kind, 'text');
  assert.match(up.b2Key, new RegExp(`^brand-voice/${workspace._id}/avatars/${a._id}/documents/\\d+-[0-9a-f]{8}\\.txt$`));
  // Archived in the same place as an uploaded file, as plain text.
  assert.strictEqual(archived.length, 1);
  assert.strictEqual(archived[0].key, up.b2Key);
  assert.strictEqual(archived[0].type, 'text/plain');
  assert.strictEqual(archived[0].text, text);
  // Learned like an upload: the text goes to the writing engine once.
  assert.strictEqual(engineCalls.length, 1);
  assert.match(engineCalls[0].url, /\/api\/rewrite$/);
  assert.strictEqual(engineCalls[0].body.userMessage, text);
  // The answer carries the avatar with its new sample.
  assert.strictEqual(r.body.avatar.uploads.length, 1);
});

test('examples: a url goes through the SSRF-guarded page reader (fetch stubbed)', async () => {
  const real = draftSource.fetchReadableText;
  const seen = [];
  // The real address check runs first; only the network part is stubbed.
  draftSource.fetchReadableText = async (url, deps) => {
    draftSource.checkUrl(url);
    seen.push({ url, hasSignal: !!(deps && deps.signal) });
    return { host: 'coach.example', title: 'How I teach', text: words(80) };
  };
  try {
    const a = await seedAvatar();
    const r = await post(a._id, { url: 'https://coach.example/blog/how-i-teach' });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.deepStrictEqual(seen, [{ url: 'https://coach.example/blog/how-i-teach', hasSignal: true }]);
    const up = (await Avatar.findById(a._id).lean()).uploads[0];
    assert.strictEqual(up.kind, 'web_page');
    assert.strictEqual(up.sourceUrl, 'https://coach.example/blog/how-i-teach');
    assert.strictEqual(up.originalName, 'How I teach');
    assert.strictEqual(up.words, 80);
    assert.strictEqual(archived.length, 1);
    // The page fetch counts toward the workspace's hourly page limit.
    assert.strictEqual((controller._test.draftFetches.get(String(workspace._id)) || []).length, 1);
  } finally {
    draftSource.fetchReadableText = real;
  }
});

test('examples: private and non-web addresses are refused by the real guard, with nothing stored', async () => {
  const a = await seedAvatar();
  for (const url of ['http://169.254.169.254/latest/meta-data', 'http://127.0.0.1/admin', 'http://10.0.0.5/', 'ftp://example.com/file']) {
    const r = await post(a._id, { url });
    assert.strictEqual(r.status, 400, `${url}: ${JSON.stringify(r.body)}`);
    assert.ok(typeof r.body.error === 'string' && r.body.error.length > 0, url);
  }
  assert.strictEqual((await Avatar.findById(a._id).lean()).uploads.length, 0);
  assert.strictEqual(archived.length, 0);
  assert.strictEqual(engineCalls.length, 0);
});

test('examples: a role without brandVoice.manage is refused before the handler', async () => {
  const a = await seedAvatar();
  for (const r0 of ['editor', 'viewer', 'client']) {
    role = r0;
    const r = await post(a._id, { text: words(80) });
    assert.strictEqual(r.status, 403, `${r0}: ${JSON.stringify(r.body)}`);
    assert.strictEqual(r.body.action, 'brandVoice.manage');
  }
  assert.strictEqual((await Avatar.findById(a._id).lean()).uploads.length, 0);
  assert.strictEqual(archived.length, 0);
  // owner and admin may add samples.
  role = 'owner';
  assert.strictEqual((await post(a._id, { text: words(60) })).status, 201);
});

test('examples: an avatar from another workspace is not found', async () => {
  const other = await Avatar.create({ workspace: new mongoose.Types.ObjectId(), createdBy: userId, name: 'Elsewhere' });
  const r = await post(other._id, { text: words(80) });
  assert.strictEqual(r.status, 404);
  assert.strictEqual((await Avatar.findById(other._id).lean()).uploads.length, 0);
});
