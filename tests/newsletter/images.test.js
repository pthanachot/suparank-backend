/**
 * Newsletter editor images (services/newsletter/imageService.js +
 * controllers/newsletterImageController.js, adminRoutes BLOCK G).
 *
 * Unit: magic-byte sniffing and header dimensions for PNG, JPEG, GIF and
 * WebP (VP8, VP8L, VP8X); SVG and other markup refused whatever the declared
 * type; data URI decoding limits; file name cleaning; the storage key shape is
 * one the public /api/b2-image route serves.
 *
 * HTTP: the BLOCK G routes are taken from the REAL admin router and re-mounted
 * without the auth gate (adminAuthzCoverage.test.js proves the gate) over a
 * real in-memory MongoDB. Only B2 is faked (require.cache), so upload, dedupe,
 * listing, the in-use check and delete run for real.
 */
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';
process.env.APP_URL = 'https://app.test';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');

const SRC = path.join(__dirname, '..', '..', 'src');

// ─── Fake B2 (keep the real pure helpers) ───────────────────────────────────
const storagePath = require.resolve(path.join(SRC, 'services/imageStorage.js'));
const realStorage = require(storagePath);
const storage = {
  enabled: true,
  objects: new Map(),
  uploads: [],
  deletes: [],
  failUpload: null,
  failDelete: null,
  uploadDelayMs: 0,
};
require.cache[storagePath] = {
  id: storagePath,
  filename: storagePath,
  loaded: true,
  exports: {
    ...realStorage,
    isEnabled: () => storage.enabled,
    uploadBuffer: async (buffer, contentType, key) => {
      if (storage.uploadDelayMs) await new Promise((r) => setTimeout(r, storage.uploadDelayMs));
      if (storage.failUpload) throw storage.failUpload;
      storage.uploads.push({ key, contentType, bytes: buffer.length });
      storage.objects.set(key, { buffer, contentType });
      return key;
    },
    deleteObject: async (key) => {
      if (storage.failDelete) throw storage.failDelete;
      storage.deletes.push(key);
      storage.objects.delete(key);
    },
  },
};

const { connect, clear, disconnect } = require('../helpers/memoryMongo');
const NewsletterAsset = require(path.join(SRC, 'models/NewsletterAsset'));
const NewsletterCampaign = require(path.join(SRC, 'models/NewsletterCampaign'));
const AdminAuditLog = require(path.join(SRC, 'models/AdminAuditLog'));
const imageService = require(path.join(SRC, 'services/newsletter/imageService'));
const controller = require(path.join(SRC, 'controllers/newsletterImageController'));
const adminRouter = require(path.join(SRC, 'routes/adminRoutes'));
const AUDIT = require(path.join(SRC, 'services/adminAuditActions'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Image fixtures (just enough header for each format) ────────────────────
let saltCounter = 0;
const salt = () => Buffer.from(`salt-${(saltCounter += 1)}-${Math.random()}`);

function png(w, h, extra = salt()) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(w, 8);
  ihdr.writeUInt32BE(h, 12);
  ihdr[16] = 8;
  ihdr[17] = 6;
  return Buffer.concat([sig, ihdr, extra]);
}

function gif(w, h) {
  const b = Buffer.alloc(13);
  b.write('GIF89a', 0, 'ascii');
  b.writeUInt16LE(w, 6);
  b.writeUInt16LE(h, 8);
  return Buffer.concat([b, salt()]);
}

function jpeg(w, h, { progressive = false, fill = false } = {}) {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const dqt = Buffer.from([0xff, 0xdb, 0x00, 0x04, 0x00, 0x00]);
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = progressive ? 0xc2 : 0xc0;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(h, 5);
  sof.writeUInt16BE(w, 7);
  const parts = [soi, app0, dqt];
  if (fill) parts.push(Buffer.from([0xff, 0xff]));
  parts.push(fill ? sof.subarray(1) : sof, Buffer.from([0xff, 0xda]), salt());
  // With fill bytes the SOF marker follows the extra 0xFF bytes directly.
  return Buffer.concat(parts);
}

function riff(chunk, body) {
  const head = Buffer.alloc(20);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(12 + body.length, 4);
  head.write('WEBP', 8, 'ascii');
  head.write(chunk, 12, 'ascii');
  head.writeUInt32LE(body.length, 16);
  return Buffer.concat([head, body, salt()]);
}

function webpLossy(w, h) {
  const body = Buffer.alloc(10);
  body[3] = 0x9d;
  body[4] = 0x01;
  body[5] = 0x2a;
  body.writeUInt16LE(w, 6);
  body.writeUInt16LE(h, 8);
  return riff('VP8 ', body);
}

function webpLossless(w, h) {
  const body = Buffer.alloc(5);
  body[0] = 0x2f;
  body.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 1);
  return riff('VP8L', body);
}

function webpExtended(w, h) {
  const body = Buffer.alloc(10);
  body.writeUIntLE(w - 1, 4, 3);
  body.writeUIntLE(h - 1, 7, 3);
  return riff('VP8X', body);
}

const dataUri = (buf, type = 'image/png') => `data:${type};base64,${buf.toString('base64')}`;

const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>');

// ─── HTTP harness ───────────────────────────────────────────────────────────
let server;
let base;
const HANDLERS = new Set(Object.values(controller).filter((fn) => typeof fn === 'function'));

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use((req, res, next) => {
    req.user = { userId: '507f191e810c19729de860ea', email: 'admin@x.co' };
    next();
  });
  const r = express.Router();
  require(path.join(SRC, 'middleware/validateIdParams'))(r);
  let mounted = 0;
  for (const layer of adminRouter.stack) {
    if (!layer.route) continue;
    const handles = layer.route.stack.map((s) => s.handle);
    const handler = handles[handles.length - 1];
    if (!HANDLERS.has(handler)) continue;
    for (const m of Object.keys(layer.route.methods)) {
      r[m](layer.route.path, handler);
      mounted += 1;
    }
  }
  app.use('/api/admin', r);
  return { app, mounted };
}

async function call(method, url, body) {
  const res = await fetch(`${base}/api/admin${url}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(20);
  }
}

const noEmDash = (body) => assert.ok(!JSON.stringify(body).includes('\u2014'), 'no em dash in API messages');

before(async () => {
  await connect();
  await Promise.all([NewsletterAsset.init(), NewsletterCampaign.init()]);
  const { app, mounted } = buildApp();
  assert.equal(mounted, 3, 'every BLOCK G route is mounted from the real admin router');
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await disconnect();
});
beforeEach(async () => {
  await clear();
  storage.enabled = true;
  storage.objects.clear();
  storage.uploads.length = 0;
  storage.deletes.length = 0;
  storage.failUpload = null;
  storage.failDelete = null;
  storage.uploadDelayMs = 0;
});

// ─── Unit ───────────────────────────────────────────────────────────────────

describe('sniffImage: type by magic bytes, size from the header', () => {
  it('reads PNG, JPEG (baseline, progressive, fill bytes), GIF and all three WebP kinds', () => {
    const { sniffImage } = imageService;
    assert.deepEqual(sniffImage(png(640, 480)), { type: 'image/png', ext: 'png', width: 640, height: 480 });
    assert.deepEqual(sniffImage(jpeg(1200, 800)), { type: 'image/jpeg', ext: 'jpg', width: 1200, height: 800 });
    assert.deepEqual(sniffImage(jpeg(300, 200, { progressive: true })), { type: 'image/jpeg', ext: 'jpg', width: 300, height: 200 });
    assert.deepEqual(sniffImage(jpeg(31, 17, { fill: true })), { type: 'image/jpeg', ext: 'jpg', width: 31, height: 17 });
    assert.deepEqual(sniffImage(gif(48, 32)), { type: 'image/gif', ext: 'gif', width: 48, height: 32 });
    assert.deepEqual(sniffImage(webpLossy(800, 600)), { type: 'image/webp', ext: 'webp', width: 800, height: 600 });
    assert.deepEqual(sniffImage(webpLossless(1000, 5000)), { type: 'image/webp', ext: 'webp', width: 1000, height: 5000 });
    assert.deepEqual(sniffImage(webpExtended(4000, 3000)), { type: 'image/webp', ext: 'webp', width: 4000, height: 3000 });
  });

  it('refuses SVG, HTML, PDF and random bytes; a damaged header has no size', () => {
    const { sniffImage } = imageService;
    assert.equal(sniffImage(SVG), null);
    assert.equal(sniffImage(Buffer.from('<html><script>alert(1)</script></html>')), null);
    assert.equal(sniffImage(Buffer.from('%PDF-1.7\n')), null);
    assert.equal(sniffImage(Buffer.from([1, 2, 3, 4, 5])), null);
    assert.equal(sniffImage(Buffer.alloc(0)), null);
    // PNG signature, then garbage where IHDR should be.
    const broken = Buffer.concat([png(10, 10).subarray(0, 8), Buffer.from('XXXXXXXXXXXXXXXXXXXX')]);
    assert.deepEqual(sniffImage(broken), { type: 'image/png', ext: 'png', width: 0, height: 0 });
    // JPEG start, then the scan begins before any frame header.
    assert.deepEqual(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0x00, 0x00])), { type: 'image/jpeg', ext: 'jpg', width: 0, height: 0 });
  });
});

describe('decodeDataUri and cleanFilename', () => {
  it('accepts base64 data URIs only, with the 5 MB cap on the decoded bytes', () => {
    const { decodeDataUri, MAX_BYTES } = imageService;
    assert.equal(decodeDataUri(dataUri(Buffer.from('hello'))).toString(), 'hello');
    // The declared type plays no part (bytes decide later).
    assert.equal(decodeDataUri('data:application/octet-stream;base64,aGk=').toString(), 'hi');
    for (const bad of [undefined, 42, '', 'https://x.test/a.png', 'data:image/png,rawtext', 'data:image/png;base64,', 'data:image/png;base64,@@@@']) {
      assert.throws(() => decodeDataUri(bad), (e) => e.status === 400 && e.code === 'invalid_image', String(bad));
    }
    const big = Buffer.alloc(MAX_BYTES + 1, 1);
    assert.throws(() => decodeDataUri(dataUri(big)), (e) => e.status === 413 && e.code === 'too_large');
    const exact = Buffer.alloc(MAX_BYTES, 1);
    assert.equal(decodeDataUri(dataUri(exact)).length, MAX_BYTES);
  });

  it('keeps a readable name with the real extension, no path or control characters', () => {
    const { cleanFilename } = imageService;
    assert.equal(cleanFilename('Team photo.JPEG', 'jpg'), 'Team photo.jpg');
    assert.equal(cleanFilename('C:\\Users\\me\\shot.png', 'png'), 'shot.png');
    assert.equal(cleanFilename('../../etc/passwd', 'gif'), 'passwd.gif');
    assert.equal(cleanFilename('a\u0000b<c>"d".svg', 'png'), 'abcd.png');
    assert.equal(cleanFilename('', 'webp'), 'image.webp');
    assert.equal(cleanFilename(undefined, 'png'), 'image.png');
    assert.equal(cleanFilename('x'.repeat(300) + '.png', 'png').length, 124);
  });

  it('builds keys the public image route serves', () => {
    const key = imageService.buildKey('png', new Date('2026-03-09T12:00:00Z'));
    assert.match(key, /^images\/newsletter\/2026\/03\/[a-f0-9]{16}\.png$/);
    assert.ok(realStorage.isServableImageKey(key));
    assert.equal(imageService.publicUrl(key), `https://app.test/api/b2-image/${key}`);
  });
});

// ─── HTTP ───────────────────────────────────────────────────────────────────

describe('POST /newsletter/images', () => {
  it('stores a PNG under the newsletter key and returns the image; audited', async () => {
    const buf = png(1200, 630);
    const res = await call('POST', '/newsletter/images', { dataUri: dataUri(buf), filename: 'Hero image.png' });
    assert.equal(res.status, 201);
    const { image } = res.body;
    assert.equal(image.width, 1200);
    assert.equal(image.height, 630);
    assert.equal(image.bytes, buf.length);
    assert.equal(image.contentType, 'image/png');
    assert.equal(image.filename, 'Hero image.png');
    assert.match(image.url, /^https:\/\/app\.test\/api\/b2-image\/images\/newsletter\/\d{4}\/\d{2}\/[a-f0-9]{16}\.png$/);
    assert.ok(image.id && image.createdAt);

    assert.equal(storage.uploads.length, 1);
    assert.equal(storage.uploads[0].contentType, 'image/png');
    assert.ok(image.url.endsWith(storage.uploads[0].key));
    const row = await NewsletterAsset.findById(image.id).lean();
    assert.equal(row.uploadedBy, 'admin@x.co');

    const log = await waitFor(() => AdminAuditLog.findOne({ action: AUDIT.NEWSLETTER_IMAGE_UPLOAD }).lean());
    assert.equal(log.targetType, 'newsletter');
    assert.equal(log.targetId, image.id);
    assert.equal(log.meta.bytes, buf.length);
  });

  it('decides the type by the bytes: a JPEG labelled SVG is stored as JPEG, an SVG labelled PNG is refused', async () => {
    const ok = await call('POST', '/newsletter/images', { dataUri: dataUri(jpeg(640, 360), 'image/svg+xml'), filename: 'photo.svg' });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.image.contentType, 'image/jpeg');
    assert.equal(ok.body.image.filename, 'photo.jpg');
    assert.match(ok.body.image.url, /\.jpg$/);

    const before = storage.uploads.length;
    const bad = await call('POST', '/newsletter/images', { dataUri: dataUri(SVG, 'image/png'), filename: 'x.png' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'unsupported_type');
    assert.equal(bad.body.error, 'Use a PNG, JPEG, GIF or WebP image.');
    assert.equal(storage.uploads.length, before, 'nothing stored');
    assert.equal(await NewsletterAsset.countDocuments(), 1);
    noEmDash(bad.body);
  });

  it('accepts GIF and WebP with their sizes', async () => {
    const g = await call('POST', '/newsletter/images', { dataUri: dataUri(gif(320, 240), 'image/gif'), filename: 'anim.gif' });
    assert.equal(g.status, 201);
    assert.deepEqual([g.body.image.contentType, g.body.image.width, g.body.image.height], ['image/gif', 320, 240]);
    const w = await call('POST', '/newsletter/images', { dataUri: dataUri(webpExtended(1600, 900), 'image/webp'), filename: 'banner.webp' });
    assert.equal(w.status, 201);
    assert.deepEqual([w.body.image.contentType, w.body.image.width, w.body.image.height], ['image/webp', 1600, 900]);
  });

  it('refuses a damaged image, a non data URI and an image over 5 MB', async () => {
    const broken = Buffer.concat([png(1, 1).subarray(0, 8), Buffer.alloc(40)]);
    const a = await call('POST', '/newsletter/images', { dataUri: dataUri(broken) });
    assert.equal(a.status, 400);
    assert.equal(a.body.code, 'invalid_image');

    const b = await call('POST', '/newsletter/images', { dataUri: 'https://example.com/a.png' });
    assert.equal(b.status, 400);
    assert.equal(b.body.code, 'invalid_image');

    const c = await call('POST', '/newsletter/images', {});
    assert.equal(c.status, 400);

    const big = Buffer.concat([png(4000, 4000), Buffer.alloc(imageService.MAX_BYTES)]);
    const d = await call('POST', '/newsletter/images', { dataUri: dataUri(big) });
    assert.equal(d.status, 413);
    assert.equal(d.body.code, 'too_large');
    assert.equal(d.body.error, 'This image is over 5 MB. Use a smaller file.');
    assert.equal(storage.uploads.length, 0);
    for (const r of [a, b, c, d]) noEmDash(r.body);
  });

  it('503 storage_unavailable with the URL hint when B2 is not configured', async () => {
    storage.enabled = false;
    const res = await call('POST', '/newsletter/images', { dataUri: dataUri(png(10, 10)) });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'storage_unavailable');
    assert.equal(res.body.error, 'Image upload needs file storage. Paste an image URL instead.');
    assert.equal(await NewsletterAsset.countDocuments(), 0);
  });

  it('a storage failure is a 502 and leaves no library row', async () => {
    storage.failUpload = new Error('B2 down');
    const res = await call('POST', '/newsletter/images', { dataUri: dataUri(png(10, 10)) });
    assert.equal(res.status, 502);
    assert.equal(res.body.code, 'storage_error');
    assert.equal(await NewsletterAsset.countDocuments(), 0);
  });

  it('the same bytes twice return the first image (200, existing) and store nothing new', async () => {
    const buf = png(200, 100);
    const first = await call('POST', '/newsletter/images', { dataUri: dataUri(buf), filename: 'a.png' });
    const second = await call('POST', '/newsletter/images', { dataUri: dataUri(buf), filename: 'b.png' });
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.existing, true);
    assert.equal(second.body.image.id, first.body.image.id);
    assert.equal(second.body.image.url, first.body.image.url);
    assert.equal(storage.uploads.length, 1);
    assert.equal(await NewsletterAsset.countDocuments(), 1);
  });

  it('two uploads of the same bytes at once keep one image and drop the extra object', async () => {
    storage.uploadDelayMs = 50;
    const buf = png(64, 64);
    const [a, b] = await Promise.all([
      call('POST', '/newsletter/images', { dataUri: dataUri(buf) }),
      call('POST', '/newsletter/images', { dataUri: dataUri(buf) }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 201]);
    assert.equal(a.body.image.id, b.body.image.id);
    assert.equal(await NewsletterAsset.countDocuments(), 1);
    await waitFor(() => storage.objects.size === 1);
    const kept = await NewsletterAsset.findOne().lean();
    assert.ok(storage.objects.has(kept.key), 'the stored object is the one the library points to');
  });
});

describe('GET /newsletter/images', () => {
  it('lists newest first, 24 per page, with storage status', async () => {
    const docs = [];
    for (let i = 0; i < 26; i += 1) {
      docs.push({
        key: `images/newsletter/2026/01/${String(i).padStart(16, '0')}.png`,
        filename: `img-${i}.png`,
        contentType: 'image/png',
        bytes: 100 + i,
        width: 10,
        height: 10,
        sha256: `hash-${i}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
      });
    }
    await NewsletterAsset.insertMany(docs);

    const p1 = await call('GET', '/newsletter/images');
    assert.equal(p1.status, 200);
    assert.equal(p1.body.images.length, 24);
    assert.equal(p1.body.images[0].filename, 'img-25.png');
    assert.deepEqual(p1.body.pagination, { page: 1, limit: 24, total: 26, pages: 2 });
    assert.equal(p1.body.storageEnabled, true);
    assert.equal(p1.body.images[0].url, 'https://app.test/api/b2-image/images/newsletter/2026/01/0000000000000025.png');

    const p2 = await call('GET', '/newsletter/images?page=2');
    assert.deepEqual(p2.body.images.map((i) => i.filename), ['img-1.png', 'img-0.png']);

    storage.enabled = false;
    const off = await call('GET', '/newsletter/images?page=abc');
    assert.equal(off.status, 200);
    assert.equal(off.body.pagination.page, 1);
    assert.equal(off.body.storageEnabled, false);
  });

  it('an empty library is an empty list, not an error', async () => {
    const res = await call('GET', '/newsletter/images');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.images, []);
    assert.deepEqual(res.body.pagination, { page: 1, limit: 24, total: 0, pages: 1 });
  });
});

describe('DELETE /newsletter/images/:id', () => {
  async function uploadOne() {
    const res = await call('POST', '/newsletter/images', { dataUri: dataUri(png(300, 200)), filename: 'pic.png' });
    assert.equal(res.status, 201);
    return res.body.image;
  }

  it('deletes an unused image from storage and the library; audited', async () => {
    const image = await uploadOne();
    const key = storage.uploads[0].key;
    const res = await call('DELETE', `/newsletter/images/${image.id}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { success: true });
    assert.deepEqual(storage.deletes, [key]);
    assert.equal(await NewsletterAsset.countDocuments(), 0);
    const log = await waitFor(() => AdminAuditLog.findOne({ action: AUDIT.NEWSLETTER_IMAGE_DELETE }).lean());
    assert.equal(log.targetId, image.id);
    assert.equal(log.meta.force, false);

    const again = await call('DELETE', `/newsletter/images/${image.id}`);
    assert.equal(again.status, 404);
    assert.equal(again.body.code, 'not_found');
  });

  it('409 in_use while a non-canceled campaign uses it (any domain), then ?force=1 deletes', async () => {
    const image = await uploadOne();
    const keyPath = new URL(image.url).pathname;
    await NewsletterCampaign.create([
      { name: 'May issue', subject: 'May', status: 'draft', content: `Intro\n\n![Hero](${image.url})\n` },
      // Inserted while the app ran on an older domain: still the same image.
      { name: 'Old', subject: 'Old', status: 'sent', content: `![x](https://old.example${keyPath})` },
      { name: 'Gone', subject: 'Gone', status: 'canceled', content: `![x](${image.url})` },
    ]);

    const res = await call('DELETE', `/newsletter/images/${image.id}`);
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'in_use');
    assert.equal(res.body.error, 'This image is used in 2 campaigns. Deleting it breaks the image there.');
    assert.equal(res.body.usage.count, 2);
    assert.deepEqual(res.body.usage.campaigns.map((c) => c.name).sort(), ['May issue', 'Old']);
    noEmDash(res.body);
    assert.equal(storage.deletes.length, 0);
    assert.equal(await NewsletterAsset.countDocuments(), 1);

    const forced = await call('DELETE', `/newsletter/images/${image.id}?force=1`);
    assert.equal(forced.status, 200);
    assert.equal(storage.deletes.length, 1);
    assert.equal(await NewsletterAsset.countDocuments(), 0);
    const log = await waitFor(() => AdminAuditLog.findOne({ action: AUDIT.NEWSLETTER_IMAGE_DELETE }).lean());
    assert.equal(log.meta.force, true);
    assert.equal(log.meta.usedIn, 2);
  });

  it('only a canceled campaign using it does not block the delete; a similar key does not either', async () => {
    const image = await uploadOne();
    await NewsletterCampaign.create([
      { name: 'Gone', subject: 'Gone', status: 'canceled', content: `![x](${image.url})` },
      // Same prefix, different file (the dot in ".png" must not match any char).
      { name: 'Other', subject: 'Other', status: 'draft', content: `![x](${image.url.replace(/\.png$/, 'xpng')})` },
    ]);
    const res = await call('DELETE', `/newsletter/images/${image.id}`);
    assert.equal(res.status, 200);
  });

  it('a storage failure keeps the library row (retry later); not found in storage still deletes', async () => {
    const image = await uploadOne();
    storage.failDelete = new Error('B2 down');
    const res = await call('DELETE', `/newsletter/images/${image.id}`);
    assert.equal(res.status, 502);
    assert.equal(res.body.code, 'delete_failed');
    assert.equal(await NewsletterAsset.countDocuments(), 1);

    storage.failDelete = Object.assign(new Error('gone'), { name: 'NoSuchKey' });
    const ok = await call('DELETE', `/newsletter/images/${image.id}`);
    assert.equal(ok.status, 200);
    assert.equal(await NewsletterAsset.countDocuments(), 0);
  });

  it('a malformed id is a 400 before the handler', async () => {
    const res = await call('DELETE', '/newsletter/images/not-an-id');
    assert.equal(res.status, 400);
  });
});
