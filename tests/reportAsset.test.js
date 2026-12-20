/**
 * Client Reports v3 (SPEC-V3 section 8): report images (ReportAsset).
 *
 *  - image headers without a package: PNG IHDR, JPEG SOFn, WebP VP8 / VP8L /
 *    VP8X; magic bytes must match the declared type; 5 MB and 8000 px caps;
 *  - the Figma import: link parsing, the images API call (token in the
 *    X-Figma-Token header only), every error path, the scale 2 -> 1 retry,
 *    the per-workspace rate limit; the token is never stored, logged,
 *    audited or echoed;
 *  - list / upload / public read against a real (in-memory) MongoDB, the
 *    upload through a real express app (express.raw on that route only:
 *    413 JSON over 5 MB), the public headers (immutable cache, nosniff,
 *    CSP, inline) and a 304 on revalidation;
 *  - wiring: route gates, the global limiter skip, deletion and re-homing;
 *  - wave 2: "Remove from library" (DELETE, hides: the list and the 200 cap
 *    leave it out, the public route keeps serving it, 1000 stored at most)
 *    and the Figma 401 / 403 / 404 mapping through a real fetch.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const express = require('express');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const ReportAsset = require('../src/models/ReportAsset');
const ReportDesign = require('../src/models/ReportDesign');
const svc = require('../src/services/reportAssetService');
const controller = require('../src/controllers/reportAssetController');
const auditService = require('../src/services/auditService');
const SPEC = require('../src/config/reportWidgetSpec.json');

/** Wave 3: a report of `workspaceId` that uses the image as page art (so removing it hides it). */
const useInReport = (assetId, workspaceId) =>
  ReportDesign.collection.insertOne({
    workspaceId,
    name: 'Uses it',
    doc: { schemaVersion: 1, format: 'a4-portrait', pages: [{ id: 'p1', name: '', background: 'white', blocks: [], backgroundImage: { assetId, fit: 'cover', opacity: 100, tone: 'light' } }] },
  });

const WS = new mongoose.Types.ObjectId();
const OTHER_WS = new mongoose.Types.ObjectId();
const ORG = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
const ASSET_RE = new RegExp(SPEC.limits.assetIdPattern);
const TOKEN = 'figd_SECRET-token-1234567890abcdef';

// ─── Image builders ──────────────────────────────────────────────

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** A real, decodable grayscale PNG of w x h. */
function png(w = 3, h = 2) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  const raw = Buffer.alloc((w + 1) * h, 0x80);
  for (let y = 0; y < h; y += 1) raw[y * (w + 1)] = 0; // filter none
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
/** Header-only PNG (signature + IHDR) of any declared size. */
function pngHeader(w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr)]);
}
const seg = (marker, payload) => {
  const len = Buffer.alloc(2);
  len.writeUInt16BE(payload.length + 2);
  return Buffer.concat([Buffer.from([0xff, marker]), len, payload]);
};
/** A JPEG header: APP0, DQT, DHT, then a SOF (`sof` marker), SOS, EOI. */
function jpeg(w, h, { sof = 0xc0, fill = false } = {}) {
  const frame = Buffer.alloc(15);
  frame[0] = 8;
  frame.writeUInt16BE(h, 1);
  frame.writeUInt16BE(w, 3);
  frame[5] = 3;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
    seg(0xdb, Buffer.alloc(65, 1)),
    // A DHT segment whose payload starts with bytes that look like a size: never read as a frame.
    seg(0xc4, Buffer.from([0x00, 0x99, 0x99, 0x99, 0x99, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
    // Fill bytes (0xFF) may sit before a marker.
    fill ? Buffer.from([0xff, 0xff]) : Buffer.alloc(0),
    seg(sof, frame),
    seg(0xda, Buffer.alloc(10)),
    Buffer.from([0xff, 0xd9]),
  ]);
}
function riff(fourcc, data) {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(data.length);
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), Buffer.from(fourcc, 'latin1'), size, data]);
  const total = Buffer.alloc(4);
  total.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from('RIFF', 'latin1'), total, body]);
}
function webpLossy(w, h) {
  const d = Buffer.alloc(10); // 3 bytes of frame tag first
  d[3] = 0x9d;
  d[4] = 0x01;
  d[5] = 0x2a;
  d.writeUInt16LE(w, 6);
  d.writeUInt16LE(h, 8);
  return riff('VP8 ', d);
}
function webpLossless(w, h) {
  const d = Buffer.alloc(5);
  d[0] = 0x2f;
  d.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 1);
  return riff('VP8L', d);
}
function webpExtended(w, h) {
  const d = Buffer.alloc(10);
  d.writeUIntLE(w - 1, 4, 3);
  d.writeUIntLE(h - 1, 7, 3);
  return riff('VP8X', d);
}

// ─── Pure: headers and checks ────────────────────────────────────

describe('image headers (no package)', () => {
  it('reads PNG, JPEG (baseline, progressive, fill bytes) and WebP (VP8, VP8L, VP8X) sizes', () => {
    assert.deepStrictEqual(svc.imageInfo(png(3, 2)), { mime: 'image/png', width: 3, height: 2 });
    assert.deepStrictEqual(svc.imageInfo(pngHeader(1588, 2246)), { mime: 'image/png', width: 1588, height: 2246 });
    assert.deepStrictEqual(svc.imageInfo(jpeg(2560, 1440)), { mime: 'image/jpeg', width: 2560, height: 1440 });
    assert.deepStrictEqual(svc.imageInfo(jpeg(640, 480, { sof: 0xc2 })), { mime: 'image/jpeg', width: 640, height: 480 });
    assert.deepStrictEqual(svc.imageInfo(jpeg(10, 20, { fill: true })), { mime: 'image/jpeg', width: 10, height: 20 });
    assert.deepStrictEqual(svc.imageInfo(webpLossy(800, 600)), { mime: 'image/webp', width: 800, height: 600 });
    assert.deepStrictEqual(svc.imageInfo(webpLossless(1632, 2112)), { mime: 'image/webp', width: 1632, height: 2112 });
    assert.deepStrictEqual(svc.imageInfo(webpExtended(2246, 1588)), { mime: 'image/webp', width: 2246, height: 1588 });
  });

  it('refuses anything else: GIF, SVG, truncated headers, a JPEG with no frame header, other RIFF files', () => {
    const bad = {
      gif: Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00', 'latin1'),
      svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'),
      html: Buffer.from('<!doctype html><html></html>'),
      truncatedPng: pngHeader(10, 10).subarray(0, 20),
      pngNoIhdr: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('tEXt', Buffer.from('x'))]),
      jpegScanFirst: Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xda, Buffer.alloc(4)), Buffer.from([0xff, 0xd9])]),
      jpegTruncated: jpeg(10, 10).subarray(0, 30),
      jpegGarbage: Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x12, 0x34]),
      wave: Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'), Buffer.alloc(20)]),
      webpShort: webpLossy(10, 10).subarray(0, 26),
      webpBadStart: (() => {
        const b = webpLossy(10, 10);
        b[23] = 0;
        return b;
      })(),
      empty: Buffer.alloc(0),
    };
    for (const [name, buf] of Object.entries(bad)) assert.equal(svc.imageInfo(buf), null, name);
    assert.equal(svc.imageInfo('not a buffer'), null);
    assert.equal(svc.imageInfo(null), null);
  });

  it('checkImage: type must match the bytes; 5 MB; 1..8000 px; plain copy', () => {
    assert.deepStrictEqual(svc.checkImage(png(3, 2), 'image/png'), { mime: 'image/png', width: 3, height: 2 });
    const code = (fn) => {
      try {
        fn();
      } catch (e) {
        return [e.status, e.code, e.message];
      }
      return null;
    };
    assert.deepStrictEqual(code(() => svc.checkImage(png(), 'image/jpeg')), [400, 'bad_image', 'This file is not a PNG, JPG or WebP image.']);
    assert.deepStrictEqual(code(() => svc.checkImage(png(), 'image/gif'))[1], 'bad_image');
    assert.deepStrictEqual(code(() => svc.checkImage(png(), ''))[1], 'bad_image');
    assert.deepStrictEqual(code(() => svc.checkImage(Buffer.alloc(0), 'image/png'))[1], 'bad_image');
    assert.deepStrictEqual(code(() => svc.checkImage(pngHeader(0, 10), 'image/png'))[1], 'bad_image');
    assert.deepStrictEqual(code(() => svc.checkImage(pngHeader(8001, 10), 'image/png')), [413, 'too_large', 'This image is too large. Keep each side under 8000 px.']);
    assert.deepStrictEqual(code(() => svc.checkImage(webpExtended(10, 8001), 'image/webp'))[1], 'too_large');
    assert.equal(svc.checkImage(pngHeader(8000, 8000), 'image/png').width, 8000, '8000 is allowed');
    const big = Buffer.concat([png(), Buffer.alloc(svc.ASSET_MAX_BYTES)]);
    assert.deepStrictEqual(code(() => svc.checkImage(big, 'image/png')), [413, 'too_large', 'Images can be up to 5 MB.']);
    for (const m of Object.values(svc.MESSAGES)) assert.doesNotMatch(m, /[—;]|SupaRank/, m);
  });

  it('cleanName and newAssetId', () => {
    assert.equal(svc.cleanName('  Cover art\n2026 '), 'Cover art 2026');
    assert.equal(svc.cleanName('x'.repeat(200)).length, 120);
    assert.equal(svc.cleanName(''), 'Report image');
    assert.equal(svc.cleanName(undefined, 'Figma frame 1:2'), 'Figma frame 1:2');
    const ids = new Set(Array.from({ length: 50 }, () => svc.newAssetId()));
    assert.equal(ids.size, 50);
    for (const id of ids) {
      assert.equal(id.length, 32);
      assert.match(id, ASSET_RE);
    }
  });
});

describe('parseFigmaUrl', () => {
  const KEY = 'aBcDeFgHiJkLmNoPqRsTuV';
  it('reads design, file, proto and board links, with or without www and scheme, node ids a-b, a:b and encoded', () => {
    const ok = [
      [`https://www.figma.com/design/${KEY}/Client-deck?node-id=12-34&t=abc-0`, '12:34'],
      [`https://figma.com/file/${KEY}/Deck?type=design&node-id=1%3A2&mode=design`, '1:2'],
      [`https://www.figma.com/proto/${KEY}/Deck?node-id=5-6&scaling=min-zoom`, '5:6'],
      [`https://www.figma.com/board/${KEY}/Board?node-id=0-1`, '0:1'],
      [`figma.com/design/${KEY}/Deck?node-id=7:8`, '7:8'],
      [`  https://www.figma.com/design/${KEY}?node-id=9-10  `, '9:10'],
    ];
    for (const [url, nodeId] of ok) assert.deepStrictEqual(svc.parseFigmaUrl(url), { fileKey: KEY, nodeId }, url);
    assert.deepStrictEqual(
      svc.parseFigmaUrl(`https://www.figma.com/design/${KEY}/branch/BrAnChKeY123/Deck?node-id=1-2`),
      { fileKey: 'BrAnChKeY123', nodeId: '1:2' },
      'a branch link uses the branch key'
    );
  });

  it('refuses links without a frame, other hosts, http, credentials, bad keys and bad node ids', () => {
    const bad = [
      `https://www.figma.com/design/${KEY}/Deck`,
      `https://www.figma.com/design/${KEY}/Deck?node-id=`,
      `https://www.figma.com/design/${KEY}/Deck?node-id=abc`,
      `https://www.figma.com/design/${KEY}/Deck?node-id=1-2-3`,
      `https://www.figma.com/design/${KEY}/Deck?node-id=I1:2;3:4`,
      `https://figma.com.evil.test/design/${KEY}/Deck?node-id=1-2`,
      `https://evil.test/design/${KEY}?node-id=1-2&x=figma.com`,
      `http://www.figma.com/design/${KEY}/Deck?node-id=1-2`,
      `https://user:pass@www.figma.com/design/${KEY}/Deck?node-id=1-2`,
      `https://www.figma.com/community/file/${KEY}?node-id=1-2`,
      `https://www.figma.com/design/bad$key/Deck?node-id=1-2`,
      `https://www.figma.com/design/short/Deck?node-id=1-2`,
      `javascript:alert(1)//figma.com/design/${KEY}?node-id=1-2`,
      '',
      null,
      42,
      'x'.repeat(3000),
    ];
    for (const url of bad) assert.equal(svc.parseFigmaUrl(url), null, String(url).slice(0, 80));
  });
});

// ─── Real database ───────────────────────────────────────────────

let audits;
const realFromReq = auditService.fromReq;
const logs = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error };

before(async () => {
  await connect();
  await ReportAsset.init();
});
after(async () => {
  await disconnect();
});
beforeEach(async () => {
  await clear();
  svc._resetFigmaRate();
  audits = [];
  auditService.fromReq = (req, entry) => {
    audits.push(entry);
  };
  logs.length = 0;
  for (const k of Object.keys(realConsole)) {
    console[k] = (...args) => {
      logs.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
  }
});
afterEach(() => {
  auditService.fromReq = realFromReq;
  Object.assign(console, realConsole);
});

const FIGMA_URL = 'https://www.figma.com/design/aBcDeFgHiJkLmNoPqRsTuV/Deck?node-id=12-34';
const SRC = 'https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/abc';

/** A fake Figma API: answers per scale; records calls. */
function figmaApi({ status = 200, body, perScale = null, throwErr = null } = {}) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    if (throwErr) throw throwErr;
    const scale = Number(new URL(url).searchParams.get('scale'));
    const r = perScale ? perScale[scale] : { status, body };
    return {
      status: r.status ?? 200,
      json: async () => {
        if (r.body instanceof Error) throw r.body;
        return r.body === undefined ? { err: null, images: { '12:34': SRC } } : r.body;
      },
    };
  };
  fn.calls = calls;
  return fn;
}

const imageFetch = (impl) => {
  const calls = [];
  const fn = async (src) => {
    calls.push(src);
    return impl(src, calls.length);
  };
  fn.calls = calls;
  return fn;
};
const tooLargeErr = () => Object.assign(new Error('PDF image refused: too large'), { code: 'PDF_IMAGE', tooLarge: true });

const importWith = (deps, body = {}) =>
  svc.importFigma({ workspaceId: WS, organizationId: ORG, userId: String(USER), url: FIGMA_URL, token: TOKEN, ...body }, deps);

async function rejectsCode(promise, status, code) {
  await assert.rejects(promise, (e) => {
    assert.equal(e.status, status, `${e.code}: ${e.message}`);
    assert.equal(e.code, code);
    return true;
  });
}

/** The token appears nowhere: logs, the stored rows, audits. */
async function assertTokenNowhere() {
  for (const line of logs) assert.ok(!line.includes(TOKEN) && !line.includes('SECRET-token'), `logged: ${line}`);
  const rows = await ReportAsset.collection.find({}).toArray();
  assert.ok(!JSON.stringify(rows).includes('SECRET-token'), 'stored');
  assert.ok(!JSON.stringify(audits).includes('SECRET-token'), 'audited');
}

describe('Figma import', () => {
  it('renders the frame at scale 2 with the token in the X-Figma-Token header only, stores a figma PNG', async () => {
    const api = figmaApi();
    const fetchImage = imageFetch(() => ({ contentType: 'image/png', body: png(4, 3) }));
    const asset = await importWith({ fetch: api, fetchImage });
    assert.equal(api.calls.length, 1);
    const u = new URL(api.calls[0].url);
    assert.equal(`${u.origin}${u.pathname}`, 'https://api.figma.com/v1/images/aBcDeFgHiJkLmNoPqRsTuV');
    assert.deepStrictEqual(Object.fromEntries(u.searchParams), { ids: '12:34', format: 'png', scale: '2' });
    assert.equal(api.calls[0].opts.headers['X-Figma-Token'], TOKEN);
    assert.ok(!api.calls[0].url.includes(TOKEN), 'never in the URL');
    assert.equal(api.calls[0].opts.redirect, 'error');
    assert.ok(api.calls[0].opts.signal, 'a timeout');
    assert.deepStrictEqual(fetchImage.calls, [SRC]);
    assert.match(asset.id, ASSET_RE);
    assert.deepStrictEqual(asset, {
      id: asset.id,
      url: `/api/public/report-assets/${asset.id}`,
      name: 'Figma frame 12:34',
      mime: 'image/png',
      size: png(4, 3).length,
      width: 4,
      height: 3,
      kind: 'figma',
      createdAt: asset.createdAt,
      folderId: null,
    });
    const row = await ReportAsset.findOne({ assetId: asset.id }).lean();
    assert.deepStrictEqual(row.figma, { fileKey: 'aBcDeFgHiJkLmNoPqRsTuV', nodeId: '12:34' });
    assert.equal(String(row.workspaceId), String(WS));
    assert.equal(String(row.organizationId), String(ORG));
    assert.equal(String(row.createdBy), String(USER));
    await assertTokenNowhere();
  });

  it('a name is kept (cleaned)', async () => {
    const asset = await importWith({ fetch: figmaApi(), fetchImage: imageFetch(() => ({ contentType: 'image/png', body: png() })) }, { name: '  Letterhead\tA4 ' });
    assert.equal(asset.name, 'Letterhead A4');
  });

  it('maps every Figma answer to its error, never echoing the token', async () => {
    const fetchImage = imageFetch(() => ({ contentType: 'image/png', body: png() }));
    const cases = [
      [{ status: 403 }, 401, 'figma_token'],
      [{ status: 401 }, 401, 'figma_token'],
      [{ status: 404 }, 404, 'figma_not_found'],
      [{ status: 400 }, 404, 'figma_not_found'],
      [{ status: 429 }, 502, 'figma_unavailable'],
      [{ status: 500 }, 502, 'figma_unavailable'],
      [{ status: 200, body: { err: null, images: { '12:34': null } } }, 404, 'figma_not_found'],
      [{ status: 200, body: { err: null, images: {} } }, 404, 'figma_not_found'],
      [{ status: 200, body: { err: null, images: { '12:34': 'http://insecure.test/x.png' } } }, 404, 'figma_not_found'],
      [{ status: 200, body: { err: 'Render timeout' } }, 502, 'figma_unavailable'],
      [{ status: 200, body: new SyntaxError('Unexpected token') }, 502, 'figma_unavailable'],
    ];
    for (const [answer, status, code] of cases) {
      svc._resetFigmaRate();
      await rejectsCode(importWith({ fetch: figmaApi(answer), fetchImage }), status, code);
    }
    svc._resetFigmaRate();
    const netErr = Object.assign(new TypeError(`fetch failed ${TOKEN}`), { cause: { code: 'ECONNREFUSED' } });
    await rejectsCode(importWith({ fetch: figmaApi({ throwErr: netErr }), fetchImage }), 502, 'figma_unavailable');
    assert.equal(await ReportAsset.countDocuments(), 0);
    await assertTokenNowhere();
  });

  it('the PNG fetch: too large at scale 2 retries at scale 1; too large twice is 413; any other failure is figma_unavailable', async () => {
    const api = figmaApi();
    const once = imageFetch((src, n) => {
      if (n === 1) throw tooLargeErr();
      return { contentType: 'image/png', body: png(2, 2) };
    });
    const asset = await importWith({ fetch: api, fetchImage: once });
    assert.deepStrictEqual(api.calls.map((c) => new URL(c.url).searchParams.get('scale')), ['2', '1']);
    assert.equal(asset.width, 2);

    await rejectsCode(importWith({ fetch: figmaApi(), fetchImage: imageFetch(() => { throw tooLargeErr(); }) }), 413, 'too_large');
    await rejectsCode(importWith({ fetch: figmaApi(), fetchImage: imageFetch(() => { throw new Error('SSRF: host resolves to private IP'); }) }), 502, 'figma_unavailable');
    await rejectsCode(importWith({ fetch: figmaApi(), fetchImage: imageFetch(() => ({ contentType: 'image/png', body: Buffer.from('<html>') })) }), 502, 'figma_unavailable');
    await rejectsCode(importWith({ fetch: figmaApi(), fetchImage: imageFetch(() => ({ contentType: 'image/jpeg', body: jpeg(10, 10) })) }), 502, 'figma_unavailable');
  });

  it('a frame over 8000 px at scale 2 is tried at scale 1; over it at scale 1 too is 413', async () => {
    const api = figmaApi();
    const sized = imageFetch((src, n) => ({ contentType: 'image/png', body: n === 1 ? pngHeader(9000, 1200) : png(5, 5) }));
    const asset = await importWith({ fetch: api, fetchImage: sized });
    assert.equal(api.calls.length, 2);
    assert.equal(asset.width, 5);
    await rejectsCode(importWith({ fetch: figmaApi(), fetchImage: imageFetch(() => ({ contentType: 'image/png', body: pngHeader(9000, 9000) })) }), 413, 'too_large');
  });

  it('checks the link and the token before calling Figma', async () => {
    const api = figmaApi();
    const fetchImage = imageFetch(() => ({ contentType: 'image/png', body: png() }));
    await rejectsCode(importWith({ fetch: api, fetchImage }, { url: 'https://www.figma.com/design/aBcDeFgHiJkLmNoPqRsTuV/Deck' }), 400, 'figma_link');
    await rejectsCode(importWith({ fetch: api, fetchImage }, { token: '   ' }), 400, 'figma_token');
    await rejectsCode(importWith({ fetch: api, fetchImage }, { token: undefined }), 400, 'figma_token');
    await rejectsCode(importWith({ fetch: api, fetchImage }, { token: 'figd_abc\r\nX-Evil: 1' }), 401, 'figma_token');
    await rejectsCode(importWith({ fetch: api, fetchImage }, { token: 'figd_ü' }), 401, 'figma_token');
    await rejectsCode(importWith({ fetch: api, fetchImage }, { token: 'x'.repeat(257) }), 401, 'figma_token');
    assert.equal(api.calls.length, 0, 'Figma was never called');
  });

  it('at most 10 imports per workspace per 10 minutes (failures count too); other workspaces are free', async () => {
    const now = Date.UTC(2026, 11, 18, 1, 0, 0);
    const fetchImage = imageFetch(() => ({ contentType: 'image/png', body: png() }));
    for (let i = 0; i < 10; i += 1) {
      const ok = i % 2 === 0;
      const p = importWith({ fetch: figmaApi(ok ? {} : { status: 404 }), fetchImage, now: now + i * 1000 });
      if (ok) await p;
      else await assert.rejects(p);
    }
    let err;
    try {
      await importWith({ fetch: figmaApi(), fetchImage, now: now + 60 * 1000 });
    } catch (e) {
      err = e;
    }
    assert.equal(err.status, 429);
    assert.equal(err.code, 'figma_rate');
    assert.equal(err.retryAfter, 9 * 60, 'until the first import leaves the window');
    await svc.importFigma({ workspaceId: OTHER_WS, url: FIGMA_URL, token: TOKEN }, { fetch: figmaApi(), fetchImage, now: now + 60 * 1000 });
    // The window slides.
    await importWith({ fetch: figmaApi(), fetchImage, now: now + svc.FIGMA_RATE_WINDOW_MS + 1 });
  });

  it('a full workspace answers 409 asset_cap before calling Figma', async () => {
    await ReportAsset.insertMany(Array.from({ length: svc.ASSETS_PER_WORKSPACE }, () => ({
      assetId: svc.newAssetId(), workspaceId: WS, kind: 'upload', mime: 'image/png', bytes: Buffer.from([1]), size: 1, width: 1, height: 1,
    })));
    const api = figmaApi();
    await rejectsCode(importWith({ fetch: api, fetchImage: imageFetch(() => ({ contentType: 'image/png', body: png() })) }), 409, 'asset_cap');
    assert.equal(api.calls.length, 0);
  });

  it('the controller answers the error JSON with Retry-After on 429 and audits a success without the token', async () => {
    const realImport = svc.importFigma;
    try {
      svc.importFigma = async () => {
        throw Object.assign(new Error(svc.MESSAGES.figma_rate), { status: 429, code: 'figma_rate', retryAfter: 120 });
      };
      const res = mkRes();
      await controller.importFigma(req({ body: { url: FIGMA_URL, token: TOKEN } }), res);
      assert.equal(res.statusCode, 429);
      assert.deepStrictEqual(res.body, { error: svc.MESSAGES.figma_rate, code: 'figma_rate', retryAfter: 120 });
      assert.equal(res.headers['retry-after'], '120');

      svc.importFigma = async (input) => {
        assert.equal(input.token, TOKEN, 'the token reaches the service');
        return { id: 'A'.repeat(32), url: '/api/public/report-assets/x', name: 'Figma frame 12:34', mime: 'image/png', size: 10, width: 1, height: 1, kind: 'figma', createdAt: null };
      };
      const ok = mkRes();
      await controller.importFigma(req({ body: { url: FIGMA_URL, token: TOKEN } }), ok);
      assert.equal(ok.statusCode, 201);
      assert.ok(!JSON.stringify(ok.body).includes('SECRET'));
      assert.deepStrictEqual(audits.map((a) => a.action), ['report.asset_figma_import']);
      assert.ok(!JSON.stringify(audits).includes('SECRET'));

      svc.importFigma = async () => {
        throw new TypeError(`Headers.append: "${TOKEN}" is an invalid header value.`);
      };
      const boom = mkRes();
      await controller.importFigma(req({ body: { url: FIGMA_URL, token: TOKEN } }), boom);
      assert.equal(boom.statusCode, 500);
      assert.ok(!JSON.stringify(boom.body).includes('SECRET'));
      await assertTokenNowhere();
    } finally {
      svc.importFigma = realImport;
    }
  });
});

// ─── Upload, list, public read ───────────────────────────────────

function mkRes() {
  const res = { statusCode: 200, body: undefined, headers: {}, sent: undefined };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b) => {
    res.body = b;
    return res;
  };
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v;
  };
  res.send = (b) => {
    res.sent = b;
    return res;
  };
  res.end = () => {
    res.ended = true;
    return res;
  };
  return res;
}

function req({ body, query = {}, headers = {}, params = {}, workspace } = {}) {
  return {
    workspace: workspace || { _id: WS, organizationId: ORG, workspaceNumber: 7 },
    params: { workspaceNumber: '7', ...params },
    query,
    headers,
    body,
    user: { userId: String(USER) },
  };
}

describe('upload, list and the public read', () => {
  it('uploadAsset stores a checked image; list is newest first without bytes; other workspaces see nothing', async () => {
    const a = await svc.uploadAsset({ workspaceId: WS, organizationId: ORG, userId: String(USER), bytes: png(3, 2), mime: 'image/png', name: 'Cover' });
    const b = await svc.uploadAsset({ workspaceId: WS, bytes: jpeg(64, 32), mime: 'image/jpeg' });
    const c = await svc.uploadAsset({ workspaceId: WS, bytes: webpLossless(20, 10), mime: 'image/webp', name: 'Band' });
    assert.equal(b.name, 'Report image');
    assert.deepStrictEqual([c.kind, c.mime, c.width, c.height], ['upload', 'image/webp', 20, 10]);
    const list = await svc.listAssets(WS);
    assert.deepStrictEqual(list.map((x) => x.id), [c.id, b.id, a.id]);
    for (const x of list) {
      assert.deepStrictEqual(Object.keys(x), ['id', 'url', 'name', 'mime', 'size', 'width', 'height', 'kind', 'createdAt', 'folderId']);
      assert.equal(x.url, `/api/public/report-assets/${x.id}`);
    }
    assert.deepStrictEqual(await svc.listAssets(OTHER_WS), []);
    assert.deepStrictEqual(await svc.listAssets('nope'), []);
  });

  it('list caps at 200 (Dec 20, M5: the list and the 200 cap agree)', async () => {
    assert.equal(svc.LIST_MAX, 200);
    await ReportAsset.insertMany(Array.from({ length: 205 }, (_, i) => ({
      assetId: svc.newAssetId(), workspaceId: WS, kind: 'upload', mime: 'image/png', bytes: Buffer.from([1]), size: 1, width: 1, height: 1, name: `n${i}`,
    })));
    assert.equal((await svc.listAssets(WS)).length, svc.LIST_MAX);
  });

  it('the 200 cap: 409 asset_cap; a racing insert over the cap is rolled back', async () => {
    await ReportAsset.insertMany(Array.from({ length: svc.ASSETS_PER_WORKSPACE - 1 }, () => ({
      assetId: svc.newAssetId(), workspaceId: WS, kind: 'upload', mime: 'image/png', bytes: Buffer.from([1]), size: 1, width: 1, height: 1,
    })));
    await svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' });
    await rejectsCode(svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' }), 409, 'asset_cap');
    assert.equal(await ReportAsset.countDocuments({ workspaceId: WS }), svc.ASSETS_PER_WORKSPACE);
    // Race: both pass the early count; the re-count deletes the extra row.
    await ReportAsset.deleteOne({ workspaceId: WS });
    const results = await Promise.allSettled([
      svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' }),
      svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' }),
    ]);
    assert.ok(results.some((r) => r.status === 'rejected' && r.reason.code === 'asset_cap'));
    assert.ok((await ReportAsset.countDocuments({ workspaceId: WS })) <= svc.ASSETS_PER_WORKSPACE);
    assert.equal(svc.MESSAGES.asset_cap, 'This workspace has reached 200 report images. Remove one to add another.');
  });

  it('the public read: bytes with their type, a year of immutable cache, nosniff, CSP, inline; 404 otherwise', async () => {
    const a = await svc.uploadAsset({ workspaceId: WS, bytes: png(3, 2), mime: 'image/png' });
    const res = mkRes();
    await controller.publicAsset({ params: { assetId: a.id } }, res);
    assert.equal(res.statusCode, 200);
    assert.ok(Buffer.isBuffer(res.sent) && res.sent.equals(png(3, 2)));
    assert.deepStrictEqual(res.headers, {
      'content-type': 'image/png',
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
      'content-disposition': 'inline',
    });
    for (const bad of ['A'.repeat(32), 'short', '../../etc/passwd', `${a.id}x`.repeat(3)]) {
      const r = mkRes();
      await controller.publicAsset({ params: { assetId: bad } }, r);
      assert.equal(r.statusCode, 404, bad);
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.deepStrictEqual(r.body, { error: 'Image not found', code: 'not_found' });
    }
  });

  describe('through a real express app (raw body on the upload route only)', () => {
    let server;
    let base;
    before(async () => {
      const app = express();
      app.use(express.json({ limit: '10mb' }));
      app.use((rq, _rs, next) => {
        rq.workspace = { _id: WS, organizationId: ORG, workspaceNumber: 7 };
        rq.user = { userId: String(USER) };
        next();
      });
      app.post('/ws/report-assets', controller.uploadBody, controller.uploadAsset);
      app.get('/ws/report-assets', controller.listAssets);
      app.delete('/ws/report-assets/:assetId', controller.removeAsset);
      app.get('/public/report-assets/:assetId', controller.publicAsset);
      server = app.listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      base = `http://127.0.0.1:${server.address().port}`;
    });
    after(() => new Promise((r) => server.close(r)));

    const upload = (body, type, name) =>
      fetch(`${base}/ws/report-assets${name === undefined ? '' : `?name=${encodeURIComponent(name)}`}`, {
        method: 'POST',
        headers: type ? { 'content-type': type } : {},
        body,
      });

    it('201 { asset }, then the list and the public bytes (ETag, 304 on revalidation)', async () => {
      const bytes = png(7, 5);
      const res = await upload(bytes, 'image/png', 'Letterhead A4');
      assert.equal(res.status, 201);
      const { asset } = await res.json();
      assert.deepStrictEqual([asset.name, asset.width, asset.height, asset.size, asset.kind], ['Letterhead A4', 7, 5, bytes.length, 'upload']);
      assert.deepStrictEqual(audits.map((a) => a.action), ['report.asset_upload']);

      const list = await (await fetch(`${base}/ws/report-assets`)).json();
      assert.deepStrictEqual(list.assets.map((x) => x.id), [asset.id]);

      const pub = await fetch(`${base}${asset.url.replace('/api', '')}`);
      assert.equal(pub.status, 200);
      assert.equal(pub.headers.get('content-type'), 'image/png');
      assert.equal(pub.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.equal(pub.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(pub.headers.get('content-security-policy'), "default-src 'none'");
      assert.equal(pub.headers.get('content-disposition'), 'inline');
      assert.ok(Buffer.from(await pub.arrayBuffer()).equals(bytes));
      const etag = pub.headers.get('etag');
      assert.ok(etag);
      // node:http, not fetch: fetch adds Cache-Control no-cache to a conditional request.
      const status = await new Promise((resolve, reject) => {
        require('http')
          .get(`${base}${asset.url.replace('/api', '')}`, { headers: { 'if-none-match': etag } }, (r) => {
            r.resume();
            resolve(r.statusCode);
          })
          .on('error', reject);
      });
      assert.equal(status, 304);
    });

    it('Dec 20 (BE-3): the bytes decide the type: a PNG named .jpg is stored as PNG, a JPEG named .png as JPEG', async () => {
      for (const [body, type, stored] of [[png(5, 4), 'image/jpeg', 'image/png'], [jpeg(10, 10), 'image/png', 'image/jpeg'], [webpLossy(6, 6), 'image/png', 'image/webp'], [png(), 'image/webp', 'image/png']]) {
        const res = await upload(body, type, 'photo.jpg');
        assert.equal(res.status, 201, `${stored} sent as ${type}`);
        const { asset } = await res.json();
        assert.equal(asset.mime, stored);
        const pub = await fetch(`${base}${asset.url.replace('/api', '')}`);
        assert.equal(pub.headers.get('content-type'), stored, 'served as what it is');
      }
    });

    it('another type, bytes that are no image, or no body: 400 bad_image', async () => {
      for (const [body, type] of [[Buffer.from('hello'), 'image/png'], [Buffer.from('GIF89a'), 'image/gif'], [Buffer.from('{"a":1}'), 'application/json'], [Buffer.from('hello'), 'text/plain'], [Buffer.alloc(0), 'image/png']]) {
        const res = await upload(body, type);
        assert.equal(res.status, 400, type);
        assert.deepStrictEqual(await res.json(), { error: 'This file is not a PNG, JPG or WebP image.', code: 'bad_image' });
      }
      assert.equal(await ReportAsset.countDocuments(), 0);
    });

    it('over 5 MB: 413 too_large JSON (never the HTML error page), nothing stored', async () => {
      const big = Buffer.concat([png(), Buffer.alloc(svc.ASSET_MAX_BYTES + 10)]);
      const res = await upload(big, 'image/png');
      assert.equal(res.status, 413);
      assert.deepStrictEqual(await res.json(), { error: 'Images can be up to 5 MB.', code: 'too_large' });
      assert.equal(await ReportAsset.countDocuments(), 0);
      // Exactly 5 MB is fine when it is an image (header-only PNG + padding).
      const edge = Buffer.concat([pngHeader(100, 100), Buffer.alloc(svc.ASSET_MAX_BYTES - pngHeader(100, 100).length)]);
      assert.equal(edge.length, svc.ASSET_MAX_BYTES);
      assert.equal((await upload(edge, 'image/png')).status, 201);
    });

    it('a content type with parameters still works; the name query is cleaned', async () => {
      const res = await upload(webpLossy(30, 20), 'image/webp; charset=binary', '\u0007 Hero\nimage ');
      assert.equal(res.status, 201);
      assert.equal((await res.json()).asset.name, 'Hero image');
    });

    it('DELETE: 204 with no body, gone from the list, the public bytes still served (a report uses it); again 204; unknown 404 JSON', async () => {
      const { asset } = await (await upload(png(4, 4), 'image/png', 'Band')).json();
      await useInReport(asset.id, WS);
      audits.length = 0;
      const del = await fetch(`${base}/ws/report-assets/${asset.id}`, { method: 'DELETE' });
      assert.equal(del.status, 204);
      assert.equal(await del.text(), '');
      assert.deepStrictEqual(audits, [{ action: 'report.asset_remove', resourceId: asset.id, meta: { purged: 0 } }]);
      assert.deepStrictEqual((await (await fetch(`${base}/ws/report-assets`)).json()).assets, []);
      const pub = await fetch(`${base}${asset.url.replace('/api', '')}`);
      assert.equal(pub.status, 200);
      assert.ok(Buffer.from(await pub.arrayBuffer()).equals(png(4, 4)));

      const again = await fetch(`${base}/ws/report-assets/${asset.id}`, { method: 'DELETE' });
      assert.equal(again.status, 204);
      assert.equal(audits.length, 1, 'audited once');
      for (const bad of ['A'.repeat(32), 'short']) {
        const r = await fetch(`${base}/ws/report-assets/${bad}`, { method: 'DELETE' });
        assert.equal(r.status, 404, bad);
        assert.deepStrictEqual(await r.json(), { error: 'This image is not in the library.', code: 'not_found' });
      }
    });

    it('wave 4: DELETE of an image no report uses hides it (public 200); once purged an hour later, the public URL and DELETE 404', async () => {
      const { asset } = await (await upload(png(4, 4), 'image/png', 'Unused')).json();
      audits.length = 0;
      const del = await fetch(`${base}/ws/report-assets/${asset.id}`, { method: 'DELETE' });
      assert.equal(del.status, 204);
      assert.deepStrictEqual(audits, [{ action: 'report.asset_remove', resourceId: asset.id, meta: { purged: 0 } }]);
      assert.equal(await ReportAsset.countDocuments({ assetId: asset.id }), 1, 'hidden, never deleted at once');
      assert.equal((await fetch(`${base}${asset.url.replace('/api', '')}`)).status, 200);
      // An hour later (the purge on the next removal) it is gone.
      await ReportAsset.updateOne({ assetId: asset.id }, { $set: { hiddenAt: new Date(Date.now() - svc.PURGE_AFTER_MS - 1000) } });
      const again = await fetch(`${base}/ws/report-assets/${asset.id}`, { method: 'DELETE' });
      assert.equal(again.status, 204);
      assert.equal(await ReportAsset.countDocuments({ assetId: asset.id }), 0, 'purged');
      assert.equal((await fetch(`${base}${asset.url.replace('/api', '')}`)).status, 404);
      const gone = await fetch(`${base}/ws/report-assets/${asset.id}`, { method: 'DELETE' });
      assert.equal(gone.status, 404);
      assert.deepStrictEqual(await gone.json(), { error: 'This image is not in the library.', code: 'not_found' });
    });
  });
});

// ─── Wave 2: remove from the library ─────────────────────────────

describe('remove from the library (hide)', () => {
  const row = (extra = {}) => ({
    assetId: svc.newAssetId(), workspaceId: WS, kind: 'upload', mime: 'image/png', bytes: Buffer.from([1]), size: 1, width: 1, height: 1, ...extra,
  });

  it('hides a used image of this workspace only; idempotent; bad ids 404; the bytes stay', async () => {
    const a = await svc.uploadAsset({ workspaceId: WS, bytes: png(3, 3), mime: 'image/png', name: 'Cover art' });
    const b = await svc.uploadAsset({ workspaceId: WS, bytes: png(2, 2), mime: 'image/png' });
    await useInReport(a.id, WS);
    const at = new Date('2026-12-18T02:00:00Z');
    await rejectsCode(svc.removeAsset(OTHER_WS, a.id), 404, 'not_found');
    assert.deepStrictEqual(await svc.removeAsset(WS, a.id, { now: at }), { removed: true, purged: 0 });
    assert.deepStrictEqual(await svc.removeAsset(WS, a.id, { now: new Date() }), { removed: false, purged: 0 });
    const stored = await ReportAsset.findOne({ assetId: a.id }).lean();
    assert.equal(stored.hiddenAt.toISOString(), at.toISOString(), 'the first removal time stays');
    assert.ok(stored.bytes, 'never deleted');
    assert.deepStrictEqual((await svc.listAssets(WS)).map((x) => x.id), [b.id]);
    const pub = await svc.getPublicAsset(a.id);
    assert.ok(pub && pub.bytes.equals(png(3, 3)), 'the public route keeps serving it');
    for (const bad of [undefined, null, '', 'short', '../x', 'A'.repeat(32), `${a.id}x`]) {
      await rejectsCode(svc.removeAsset(WS, bad), 404, 'not_found');
    }
    await rejectsCode(svc.removeAsset('nope', a.id), 404, 'not_found');
    assert.equal(svc.MESSAGES.not_found, 'This image is not in the library.');
  });

  it('rows stored before the field existed are listed and removable', async () => {
    const legacy = row();
    await ReportAsset.collection.insertOne({ ...legacy, createdAt: new Date() });
    assert.deepStrictEqual((await svc.listAssets(WS)).map((x) => x.id), [legacy.assetId]);
    assert.deepStrictEqual(await svc.removeAsset(WS, legacy.assetId), { removed: true, purged: 0 });
    assert.deepStrictEqual(await svc.listAssets(WS), []);
  });

  it('the 200 cap counts listed images: removing one makes room; 1000 stored (hidden too) is the hard limit', async () => {
    await ReportAsset.insertMany(Array.from({ length: svc.ASSETS_PER_WORKSPACE }, () => row()));
    await rejectsCode(svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' }), 409, 'asset_cap');
    const one = await ReportAsset.findOne({ workspaceId: WS }).lean();
    await svc.removeAsset(WS, one.assetId);
    const added = await svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' });
    assert.ok(added.id);
    assert.equal(await ReportAsset.countDocuments({ workspaceId: WS, hiddenAt: null }), svc.ASSETS_PER_WORKSPACE);

    await ReportAsset.deleteMany({});
    await ReportAsset.insertMany(Array.from({ length: svc.ASSETS_STORED_MAX - 1 }, () => row({ hiddenAt: new Date() })));
    await svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' });
    await assert.rejects(svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' }), (e) => {
      assert.equal(e.status, 409);
      assert.equal(e.code, 'asset_cap');
      assert.equal(e.message, 'This workspace has reached its limit for report images.');
      return true;
    });
    assert.equal(await ReportAsset.countDocuments({ workspaceId: WS }), svc.ASSETS_STORED_MAX);
    // Other workspaces are not affected.
    assert.ok((await svc.uploadAsset({ workspaceId: OTHER_WS, bytes: png(), mime: 'image/png' })).id);
  });

  it('the Figma import checks the same caps before calling Figma', async () => {
    await ReportAsset.insertMany(Array.from({ length: svc.ASSETS_PER_WORKSPACE }, () => row()));
    const api = figmaApi();
    await rejectsCode(importWith({ fetch: api, fetchImage: imageFetch(() => ({ contentType: 'image/png', body: png() })) }), 409, 'asset_cap');
    assert.equal(api.calls.length, 0);
  });

  it('the controller: 204 and an audit entry on removal, none when it was removed before; 404 JSON otherwise', async () => {
    const a = await svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' });
    await useInReport(a.id, WS);
    const res = mkRes();
    await controller.removeAsset(req({ params: { assetId: a.id } }), res);
    assert.equal(res.statusCode, 204);
    assert.equal(res.ended, true);
    assert.equal(res.body, undefined);
    assert.deepStrictEqual(audits, [{ action: 'report.asset_remove', resourceId: a.id, meta: { purged: 0 } }]);
    const again = mkRes();
    await controller.removeAsset(req({ params: { assetId: a.id } }), again);
    assert.equal(again.statusCode, 204);
    assert.equal(audits.length, 1);
    const other = mkRes();
    await controller.removeAsset(req({ params: { assetId: a.id }, workspace: { _id: OTHER_WS } }), other);
    assert.equal(other.statusCode, 404);
    assert.deepStrictEqual(other.body, { error: 'This image is not in the library.', code: 'not_found' });
  });
});

// ─── Wave 2: Figma answers through a real fetch ──────────────────

describe('Figma error mapping through a real fetch (a local server answering like Figma)', () => {
  let server;
  let base;
  let answer;
  const seen = [];
  before(async () => {
    server = require('http').createServer((rq, rs) => {
      seen.push({ url: rq.url, token: rq.headers['x-figma-token'] });
      rs.writeHead(answer.status, { 'content-type': 'application/json' });
      rs.end(JSON.stringify(answer.body));
    });
    server.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((r) => server.close(r)));

  /** The real global fetch, pointed at the local server instead of api.figma.com. */
  const localFigma = (url, opts) => fetch(url.replace('https://api.figma.com', base), opts);

  it('403 (Figma\'s invalid token answer) and 401 map to figma_token; 404 to figma_not_found; 500 to figma_unavailable', async () => {
    const fetchImage = imageFetch(() => ({ contentType: 'image/png', body: png() }));
    const cases = [
      [{ status: 403, body: { status: 403, err: 'Invalid token' } }, 401, 'figma_token', 'Figma did not accept that token.'],
      [{ status: 401, body: { status: 401, err: 'Unauthorized' } }, 401, 'figma_token', 'Figma did not accept that token.'],
      [{ status: 404, body: { status: 404, err: 'Not found' } }, 404, 'figma_not_found', 'Figma could not find that frame. Check the link and that the token can open the file.'],
      [{ status: 500, body: { status: 500, err: 'Internal' } }, 502, 'figma_unavailable', 'Figma did not answer. Try again in a minute.'],
      [{ status: 200, body: { err: null, images: { '12:34': null } } }, 404, 'figma_not_found', 'Figma could not find that frame. Check the link and that the token can open the file.'],
    ];
    for (const [a, status, code, message] of cases) {
      svc._resetFigmaRate();
      answer = a;
      await assert.rejects(importWith({ fetch: localFigma, fetchImage }), (e) => {
        assert.equal(e.status, status, `${a.status}: ${e.code}`);
        assert.equal(e.code, code);
        assert.equal(e.message, message);
        assert.ok(!e.message.includes(TOKEN));
        return true;
      });
    }
    assert.equal(fetchImage.calls.length, 0, 'no PNG fetched after an error');
    assert.ok(seen.every((x) => x.token === TOKEN), 'the token went in the header');
    assert.ok(seen.every((x) => !x.url.includes('SECRET')), 'never in the URL');
    assert.equal(await ReportAsset.countDocuments(), 0);
    await assertTokenNowhere();
  });

  it('a 403 on the scale 1 retry (after a too-large scale 2 frame) is still figma_token', async () => {
    let n = 0;
    const flaky = async (url, opts) => {
      n += 1;
      answer = n === 1 ? { status: 200, body: { err: null, images: { '12:34': SRC } } } : { status: 403, body: { status: 403, err: 'Invalid token' } };
      return localFigma(url, opts);
    };
    const fetchImage = imageFetch(() => {
      throw tooLargeErr();
    });
    await rejectsCode(importWith({ fetch: flaky, fetchImage }), 401, 'figma_token');
    assert.equal(n, 2);
  });

  it('a success through the real fetch stores the frame', async () => {
    answer = { status: 200, body: { err: null, images: { '12:34': SRC } } };
    const asset = await importWith({ fetch: localFigma, fetchImage: imageFetch(() => ({ contentType: 'image/png', body: png(6, 4) })) });
    assert.deepStrictEqual([asset.kind, asset.width, asset.height], ['figma', 6, 4]);
  });
});

// ─── Wiring ──────────────────────────────────────────────────────

describe('wiring', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'workspaceRoutes.js'), 'utf8');
  const routeLine = (method, p) => src.split('\n').find((l) => l.startsWith(`router.${method}('/:workspaceNumber${p}',`));

  it('workspace routes: list analysis:read, upload and Figma analysis:use, no credit or feature gate', () => {
    const expected = [
      ['get', '/report-assets', "rwr, rp('analysis', 'read'), reportAssetController.listAssets"],
      ['post', '/report-assets', "rwr, rp('analysis', 'use'), reportAssetController.uploadBody, reportAssetController.uploadAsset"],
      ['post', '/report-assets/figma', "rwr, rp('analysis', 'use'), reportAssetController.importFigma"],
      ['delete', '/report-assets/:assetId', "rwr, rp('analysis', 'use'), reportAssetController.removeAsset"],
      ['get', '/reports/:period/png', "rwr, rp('analysis', 'read'), reportController.downloadPng"],
    ];
    for (const [method, p, chain] of expected) {
      const line = routeLine(method, p);
      assert.ok(line, `${method} ${p} is registered`);
      assert.ok(line.includes(chain), line);
      assert.doesNotMatch(line, /\brc\(|\brf\(/, line);
    }
    // The raw parser is on the upload route only.
    assert.equal(src.split('\n').filter((l) => l.includes('uploadBody')).length, 1);
  });

  it('the router registers them with the raw parser only on the upload', () => {
    const router = require('../src/routes/workspaceRoutes');
    const layer = (method, p) => router.stack.find((l) => l.route && l.route.path === `/:workspaceNumber${p}` && l.route.methods[method]);
    const handles = (method, p) => layer(method, p).route.stack.map((s) => s.handle);
    assert.ok(handles('post', '/report-assets').includes(controller.uploadBody));
    assert.ok(!handles('post', '/report-assets/figma').includes(controller.uploadBody));
    assert.ok(!handles('get', '/report-assets').includes(controller.uploadBody));
  });

  it('public route: GET /report-assets/:assetId with its own limiter; the global limiter skips it', () => {
    const router = require('../src/routes/publicRoutes');
    const l = router.stack.find((x) => x.route && x.route.path === '/report-assets/:assetId' && x.route.methods.get);
    assert.ok(l);
    const stack = l.route.stack.map((s) => s.handle);
    assert.equal(stack[stack.length - 1], controller.publicAsset);
    assert.ok(stack.length === 2 && typeof stack[0].resetKey === 'function', 'a rate limiter first');
    const { skip } = require('../src/middleware/apiRateLimit');
    assert.equal(skip({ originalUrl: `/api/public/report-assets/${'A'.repeat(32)}` }), true);
    assert.equal(skip({ originalUrl: '/api/workspace/7/report-assets' }), false, 'the workspace routes stay limited');
  });

  it('workspace deletion and moves cover report images', () => {
    const deletion = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'deletionService.js'), 'utf8');
    assert.match(deletion, /_del\(counts, 'reportAssets', ReportAsset, \{ workspaceId \}\)/);
    assert.match(deletion, /\['reportAssets', ReportAsset\]/);
    assert.ok(require('../src/services/workspaceRehome').REHOME_MODELS.includes('ReportAsset'));
  });

  it('the model: unique assetId, the list index, no token field', () => {
    const idx = ReportAsset.schema.indexes().map(([fields, opts]) => [JSON.stringify(fields), Boolean(opts && opts.unique)]);
    assert.ok(idx.some(([f]) => f === '{"workspaceId":1,"createdAt":-1}'));
    assert.ok(ReportAsset.schema.path('assetId').options.unique);
    assert.ok(!Object.keys(ReportAsset.schema.paths).some((p) => /token/i.test(p)));
  });
});

// ─── Dec 20 (SPEC-ASSETS, lane ASSETS-BE) ────────────────────────

describe('Dec 20: kinds, rename, CgBI, references', () => {
  const row = (extra = {}) => ({
    assetId: svc.newAssetId(), workspaceId: WS, organizationId: ORG, kind: 'upload', mime: 'image/png', bytes: Buffer.from([1]), size: 1, width: 1, height: 1, ...extra,
  });
  /** An Apple CgBI PNG: the signature, then a CgBI chunk before IHDR. */
  const cgbi = () => Buffer.concat([png().subarray(0, 8), pngChunk('CgBI', Buffer.from([0x50, 0x00, 0x20, 0x02])), png().subarray(8)]);

  it('the model knows the page and brand kinds; library kinds are upload and figma', () => {
    assert.deepStrictEqual(ReportAsset.schema.path('kind').enumValues, ['upload', 'figma', 'page', 'brand']);
    assert.deepStrictEqual(svc.LISTED_KINDS, ['upload', 'figma']);
  });

  it('BE-3 at the service: the declared type must be one of the three, the bytes decide', async () => {
    const a = await svc.uploadAsset({ workspaceId: WS, bytes: png(3, 2), mime: 'image/jpeg', name: 'logo.jpg' });
    assert.deepStrictEqual([a.mime, a.width, a.height], ['image/png', 3, 2]);
    await rejectsCode(svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/gif' }), 400, 'bad_image');
    await rejectsCode(svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: undefined }), 400, 'bad_image');
    // checkImage with a type stays strict (other callers rely on it).
    assert.throws(() => svc.checkImage(png(), 'image/jpeg'), (e) => e.code === 'bad_image');
  });

  it('BE-8: an Apple CgBI PNG gets its own plain message', async () => {
    assert.equal(svc.isCgbiPng(cgbi()), true);
    assert.equal(svc.isCgbiPng(png()), false);
    await assert.rejects(svc.uploadAsset({ workspaceId: WS, bytes: cgbi(), mime: 'image/png' }), (e) => {
      assert.equal(e.status, 400);
      assert.equal(e.code, 'bad_image');
      assert.equal(e.message, 'This PNG uses an Apple format that browsers cannot show. Open it in an image app, save it as PNG or JPG, and try again.');
      assert.doesNotMatch(e.message, /[—;]/);
      return true;
    });
  });

  it('page and brand images are never listed, never in the 200 listed cap; pages count in the stored cap', async () => {
    const up = await svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' });
    await ReportAsset.insertMany([row({ kind: 'page', hiddenAt: new Date() }), row({ kind: 'page', hiddenAt: null }), row({ kind: 'brand', workspaceId: null })]);
    assert.deepStrictEqual((await svc.listAssets(WS)).map((x) => x.id), [up.id]);
    // 199 more uploads fill the listed cap; pages do not count.
    await ReportAsset.deleteMany({ assetId: up.id });
    await ReportAsset.insertMany(Array.from({ length: svc.ASSETS_PER_WORKSPACE - 1 }, () => row()));
    const last = await svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' });
    assert.ok(last.id, 'pages left room for the 200th upload');
    await rejectsCode(svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' }), 409, 'asset_cap');
    // Stored: pages count.
    await ReportAsset.deleteMany({});
    await ReportAsset.insertMany(Array.from({ length: svc.ASSETS_STORED_MAX - 1 }, () => row({ kind: 'page', hiddenAt: new Date() })));
    await svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' });
    await rejectsCode(svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png' }), 409, 'asset_cap');
  });

  it('storeAsset: upload, figma or page (stored hidden); never brand; the bytes decide the type', async () => {
    const p = await svc.storeAsset({ workspaceId: WS, organizationId: ORG, bytes: png(4, 4), name: 'deck page 1', kind: 'page' });
    const stored = await ReportAsset.findOne({ assetId: p.id }).lean();
    assert.deepStrictEqual([stored.kind, stored.mime, Boolean(stored.hiddenAt), stored.name], ['page', 'image/png', true, 'deck page 1']);
    await rejectsCode(svc.storeAsset({ workspaceId: WS, bytes: png(), kind: 'brand' }), 400, 'bad_request');
    await rejectsCode(svc.storeAsset({ workspaceId: WS, bytes: Buffer.from('x'), kind: 'page' }), 400, 'bad_image');
    assert.equal((await svc.storeAsset({ workspaceId: WS, bytes: jpeg(8, 8) })).mime, 'image/jpeg');
  });

  it('rename: a library image only, cleaned; empty is 400 bad_name; others 404', async () => {
    const a = await svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png', name: 'Old' });
    const renamed = await svc.renameAsset(WS, a.id, '  New\nname  ');
    assert.deepStrictEqual([renamed.id, renamed.name], [a.id, 'New name']);
    assert.deepStrictEqual(Object.keys(renamed), ['id', 'url', 'name', 'mime', 'size', 'width', 'height', 'kind', 'createdAt', 'folderId']);
    assert.equal((await svc.listAssets(WS))[0].name, 'New name');
    assert.equal((await svc.renameAsset(WS, a.id, 'x'.repeat(300))).name.length, 120);
    for (const bad of ['', '   ', '\u0007', null, 42]) {
      await assert.rejects(svc.renameAsset(WS, a.id, bad), (e) => e.status === 400 && e.code === 'bad_name' && e.message === 'Give the image a name.');
    }
    await rejectsCode(svc.renameAsset(OTHER_WS, a.id, 'Hi'), 404, 'not_found');
    await rejectsCode(svc.renameAsset(WS, 'A'.repeat(32), 'Hi'), 404, 'not_found');
    await rejectsCode(svc.renameAsset(WS, 'bad', 'Hi'), 404, 'not_found');
    const page = row({ kind: 'page', hiddenAt: new Date() });
    await ReportAsset.collection.insertOne(page);
    await rejectsCode(svc.renameAsset(WS, page.assetId, 'Hi'), 404, 'not_found');
    await svc.removeAsset(WS, a.id);
    await rejectsCode(svc.renameAsset(WS, a.id, 'Hi'), 404, 'not_found');
  });

  it('a page image cannot be removed from the library (it is not in it): 404', async () => {
    const page = row({ kind: 'page', hiddenAt: new Date() });
    await ReportAsset.collection.insertOne(page);
    await rejectsCode(svc.removeAsset(WS, page.assetId), 404, 'not_found');
  });

  it('PATCH through the controller: 200 { asset }; 400 and 404 JSON', async () => {
    const a = await svc.uploadAsset({ workspaceId: WS, bytes: png(), mime: 'image/png', name: 'Old' });
    const ok = mkRes();
    await controller.renameAsset(req({ params: { assetId: a.id }, body: { name: 'Cover' } }), ok);
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.asset.name, 'Cover');
    const empty = mkRes();
    await controller.renameAsset(req({ params: { assetId: a.id }, body: { name: '' } }), empty);
    assert.deepStrictEqual([empty.statusCode, empty.body], [400, { error: 'Give the image a name.', code: 'bad_name' }]);
    const noBody = mkRes();
    await controller.renameAsset(req({ params: { assetId: a.id }, body: undefined }), noBody);
    assert.equal(noBody.statusCode, 400);
    const missing = mkRes();
    await controller.renameAsset(req({ params: { assetId: 'A'.repeat(32) }, body: { name: 'x' } }), missing);
    assert.deepStrictEqual([missing.statusCode, missing.body.code], [404, 'not_found']);
  });

  it('assetIdOfUrl: the relative path, or an absolute link to it on any host', () => {
    const id = svc.newAssetId();
    assert.equal(svc.assetIdOfUrl(`/api/public/report-assets/${id}`), id);
    assert.equal(svc.assetIdOfUrl(`https://app.suparank.ai/api/public/report-assets/${id}`), id);
    assert.equal(svc.assetIdOfUrl(`https://reports.agency.com/api/public/report-assets/${id}`), id);
    assert.equal(svc.assetIdOfUrl(`http://localhost:3651/api/public/report-assets/${id}`), id);
    for (const bad of [`https://x.com/api/public/report-assets/${id}?a=1`, `https://x.com/other/${id}`, '/api/public/report-assets/short', null, 42, '']) {
      assert.equal(svc.assetIdOfUrl(bad), null, String(bad));
    }
  });

  it('BE-6: the purge keeps images used through an absolute link, params.clientLogo or the org brand logo', async () => {
    const BrandConfig = require('../src/models/BrandConfig');
    const Workspace = require('../src/models/Workspace');
    await Workspace.collection.insertOne({ _id: WS, name: 'WS', organizationId: ORG, workspaceNumber: 9401 });
    const ids = {};
    for (const k of ['absolute', 'clientLogo', 'publishedClientLogo', 'brandLogo', 'brandIcon', 'unused']) {
      ids[k] = svc.newAssetId();
      await ReportAsset.collection.insertOne(row({ assetId: ids[k], hiddenAt: new Date(Date.now() - svc.PURGE_AFTER_MS - 1000) }));
    }
    await ReportDesign.collection.insertOne({
      workspaceId: WS,
      name: 'Absolute and client logo',
      doc: {
        schemaVersion: 1,
        format: 'a4-portrait',
        params: { clientLogo: ids.clientLogo },
        pages: [{ id: 'p1', blocks: [{ id: 'b', type: 'image', x: 0, y: 0, w: 10, h: 10, props: { url: `https://app.example.com/api/public/report-assets/${ids.absolute}` } }] }],
      },
      published: { doc: { schemaVersion: 1, pages: [], params: { clientLogo: ids.publishedClientLogo } } },
    });
    await BrandConfig.collection.insertOne({
      scopeKey: String(ORG),
      organizationId: ORG,
      logoUrl: `/api/public/report-assets/${ids.brandLogo}`,
      logoIconUrl: `https://app.example.com/api/public/report-assets/${ids.brandIcon}`,
    });
    const used = await svc.referencedAssetIds(Object.values(ids), { workspaceIds: [WS], organizationId: ORG });
    assert.deepStrictEqual([...used].sort(), [ids.absolute, ids.clientLogo, ids.publishedClientLogo, ids.brandLogo, ids.brandIcon].sort());
    assert.deepStrictEqual(await svc.purgeHiddenAssets(WS), { purged: 1 });
    assert.equal(await svc.getPublicAsset(ids.unused), null);
    for (const k of ['absolute', 'clientLogo', 'publishedClientLogo', 'brandLogo', 'brandIcon']) assert.ok(await svc.getPublicAsset(ids[k]), k);
  });

  it('BE-6: deleting a workspace keeps an image another workspace uses as its client logo', async () => {
    const Workspace = require('../src/models/Workspace');
    await Workspace.collection.insertMany([
      { _id: WS, name: 'A', organizationId: ORG, workspaceNumber: 9402 },
      { _id: OTHER_WS, name: 'B', organizationId: ORG, workspaceNumber: 9403 },
    ]);
    const logo = row();
    await ReportAsset.collection.insertOne(logo);
    await ReportDesign.collection.insertOne({ workspaceId: OTHER_WS, name: 'B report', doc: { schemaVersion: 1, pages: [], params: { clientLogo: logo.assetId } } });
    assert.deepStrictEqual(await svc.keepReferencedAssets(WS), { kept: 1 });
    const moved = await ReportAsset.findOne({ assetId: logo.assetId }).lean();
    assert.equal(moved.workspaceId, null);
  });

  it('BE-11: after a workspace moves to another org, the old org still protects the images it uses', async () => {
    const Workspace = require('../src/models/Workspace');
    const OrgReportTemplate = require('../src/models/OrgReportTemplate');
    const { rehomeRows } = require('../src/services/workspaceRehome');
    const NEW_ORG = new mongoose.Types.ObjectId();
    // WS moved from ORG to NEW_ORG (the move saves the workspace first). OTHER_WS stays in ORG.
    await Workspace.collection.insertMany([
      { _id: WS, name: 'Moved', organizationId: NEW_ORG, workspaceNumber: 9404 },
      { _id: OTHER_WS, name: 'Stays', organizationId: ORG, workspaceNumber: 9405 },
    ]);
    const old = new Date(Date.now() - svc.PURGE_AFTER_MS - 1000);
    const inTemplate = row({ hiddenAt: old });
    const inOldOrgReport = row({ hiddenAt: old });
    const unused = row({ hiddenAt: old });
    const listed = row();
    await ReportAsset.collection.insertMany([inTemplate, inOldOrgReport, unused, listed]);
    await OrgReportTemplate.collection.insertOne({
      organizationId: ORG,
      name: 'Agency template',
      doc: { schemaVersion: 1, pages: [{ id: 'p1', blocks: [], backgroundImage: { assetId: inTemplate.assetId } }] },
    });
    await ReportDesign.collection.insertOne({ workspaceId: OTHER_WS, name: 'Old org report', doc: { schemaVersion: 1, pages: [], params: { clientLogo: inOldOrgReport.assetId } } });

    await rehomeRows(WS, NEW_ORG);
    const orgOf = async (r) => String((await ReportAsset.findOne({ assetId: r.assetId }).lean()).organizationId);
    assert.equal(await orgOf(inTemplate), String(ORG), 'used by the old org: keeps its id');
    assert.equal(await orgOf(inOldOrgReport), String(ORG));
    assert.equal(await orgOf(unused), String(NEW_ORG));
    assert.equal(await orgOf(listed), String(NEW_ORG));
    // Every image stays in the moved workspace's library and caps.
    assert.equal(await ReportAsset.countDocuments({ workspaceId: WS }), 4);

    // The purge (it reads the live org, NEW_ORG) keeps what the old org uses.
    assert.deepStrictEqual(await svc.purgeHiddenAssets(WS), { purged: 1 });
    assert.equal(await svc.getPublicAsset(unused.assetId), null);
    assert.ok(await svc.getPublicAsset(inTemplate.assetId));
    assert.ok(await svc.getPublicAsset(inOldOrgReport.assetId));

    // Deleting the moved workspace hands the old org's images to the old org.
    assert.deepStrictEqual(await svc.keepReferencedAssets(WS), { kept: 2 });
    for (const r of [inTemplate, inOldOrgReport]) {
      const kept = await ReportAsset.findOne({ assetId: r.assetId }).lean();
      assert.deepStrictEqual([kept.workspaceId, String(kept.organizationId)], [null, String(ORG)]);
    }
    const listedRow = await ReportAsset.findOne({ assetId: listed.assetId }).lean();
    assert.equal(String(listedRow.workspaceId), String(WS), 'nothing uses it: left for the deletion');

    // Once the old org stops using an image, a later move re-homes it.
    await OrgReportTemplate.deleteMany({});
    await ReportDesign.deleteMany({});
    await ReportAsset.updateMany({ assetId: inTemplate.assetId }, { $set: { workspaceId: WS } });
    await rehomeRows(WS, NEW_ORG);
    assert.equal(await orgOf(inTemplate), String(NEW_ORG));
  });

  it('BE-11: a failed check re-homes no image (the old org keeps protecting them), other rows still move', async () => {
    const { rehomeRows } = require('../src/services/workspaceRehome');
    const NEW_ORG = new mongoose.Types.ObjectId();
    const a = row();
    await ReportAsset.collection.insertOne(a);
    await ReportDesign.collection.insertOne({ workspaceId: WS, name: 'Moved report', doc: { schemaVersion: 1, pages: [] } });
    const realUsed = svc.usedByFormerOrgs;
    const errors = [];
    svc.usedByFormerOrgs = async () => {
      throw new Error('scan failed');
    };
    try {
      await rehomeRows(WS, NEW_ORG, { onError: (name, err) => errors.push([name, err.message]) });
    } finally {
      svc.usedByFormerOrgs = realUsed;
    }
    assert.deepStrictEqual(errors, [['ReportAsset', 'scan failed']]);
    assert.equal(String((await ReportAsset.findOne({ assetId: a.assetId }).lean()).organizationId), String(ORG));
    const design = await ReportDesign.findOne({ workspaceId: WS }).lean();
    assert.equal(String(design.organizationId), String(NEW_ORG));
  });

  it('a brand logo (no workspace) is never purged or moved by a workspace job', async () => {
    const brand = row({ kind: 'brand', workspaceId: null, hiddenAt: new Date(0) });
    await ReportAsset.collection.insertOne(brand);
    assert.deepStrictEqual(await svc.purgeHiddenAssets(WS), { purged: 0 });
    assert.deepStrictEqual(await svc.keepReferencedAssets(WS), { kept: 0 });
    assert.ok(await svc.getPublicAsset(brand.assetId));
  });

  it('assertRoomFor and discardAssets (the PDF import helpers)', async () => {
    await svc.assertRoomFor(WS, { count: 30 });
    await ReportAsset.insertMany(Array.from({ length: svc.ASSETS_STORED_MAX - 10 }, () => row({ kind: 'page', hiddenAt: new Date() })));
    await svc.assertRoomFor(WS, { count: 10 });
    await rejectsCode(svc.assertRoomFor(WS, { count: 11 }), 409, 'asset_cap');
    const a = await svc.storeAsset({ workspaceId: WS, bytes: png(), kind: 'page' });
    const b = await svc.storeAsset({ workspaceId: OTHER_WS, bytes: png(), kind: 'page' });
    assert.equal(await svc.discardAssets(WS, [a.id, b.id, 'bad']), 1, 'this workspace only');
    assert.ok(await svc.getPublicAsset(b.id));
    assert.equal(await svc.discardAssets(WS, []), 0);
  });
});
