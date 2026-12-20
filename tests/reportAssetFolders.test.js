/**
 * Dec 20: report image library folders ("Uploads > Folders").
 *
 *  - reportAssetFolderService: list (oldest first, at most 50), create (name
 *    cleaned to 60 characters, duplicates allowed, 50 per workspace, a race
 *    at 49 leaves exactly 50), rename, delete (the images stay in the
 *    library and move back to the top, folderId null);
 *  - PATCH report-assets/:assetId { name?, folderId? }: move, unfile, both
 *    keys, nothing to change, another workspace's folder, a folder deleted
 *    while the image moves into it;
 *  - POST report-assets?folderId=: files the upload, an unknown, malformed
 *    or other workspace's folder is ignored (never an error);
 *  - serializeAsset carries folderId; the list shows it;
 *  - workspace deletion: the folders go, images kept for the org leave
 *    their folder (keepReferencedAssets);
 *  - wiring: the routes, their gates, their order before :assetId, the
 *    global limiter, the param validator, the audit entries.
 * Pure tests first, then a real (in-memory) MongoDB.
 */
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const mongoose = require('mongoose');
const { connect, clear, disconnect } = require('./helpers/memoryMongo');

const ReportAsset = require('../src/models/ReportAsset');
const ReportAssetFolder = require('../src/models/ReportAssetFolder');
const folders = require('../src/services/reportAssetFolderService');
const svc = require('../src/services/reportAssetService');
const controller = require('../src/controllers/reportAssetController');
const auditService = require('../src/services/auditService');

const WS = new mongoose.Types.ObjectId();
const OTHER_WS = new mongoose.Types.ObjectId();
const ORG = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();

// ─── A real, decodable PNG ───────────────────────────────────────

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
function png(w = 3, h = 2) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const raw = Buffer.alloc((w + 1) * h, 0x80);
  for (let y = 0; y < h; y += 1) raw[y * (w + 1)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ─── Helpers ─────────────────────────────────────────────────────

async function rejectsCode(promise, status, code, message) {
  await assert.rejects(promise, (e) => {
    assert.equal(e.status, status, `${e.code}: ${e.message}`);
    assert.equal(e.code, code);
    if (message !== undefined) assert.equal(e.message, message);
    return true;
  });
}

function mkRes() {
  const res = { statusCode: 200, body: undefined, headers: {}, ended: false };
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

const row = (extra = {}) => ({
  assetId: svc.newAssetId(),
  workspaceId: WS,
  organizationId: ORG,
  kind: 'upload',
  mime: 'image/png',
  bytes: Buffer.from([1]),
  size: 1,
  width: 1,
  height: 1,
  hiddenAt: null,
  folderId: null,
  ...extra,
});

const upload = (extra = {}) => svc.uploadAsset({ workspaceId: WS, organizationId: ORG, bytes: png(), mime: 'image/png', ...extra });
const stored = async (assetId) => ReportAsset.findOne({ assetId }).lean();
const folderOf = async (assetId) => {
  const r = await stored(assetId);
  return r && r.folderId ? String(r.folderId) : null;
};

// ─── Pure ────────────────────────────────────────────────────────

describe('folders: pure parts', () => {
  it('caps and copy: 50 folders, 60 characters, plain sentences (no em dash, no semicolon)', () => {
    assert.equal(folders.FOLDERS_PER_WORKSPACE, 50);
    assert.equal(folders.FOLDER_NAME_MAX, 60);
    assert.deepStrictEqual(folders.MESSAGES, {
      bad_folder_name: 'Give the folder a name.',
      folder_cap: 'This workspace has reached 50 folders. Delete one to add another.',
      folder_not_found: 'This folder is no longer there.',
    });
    for (const m of [...Object.values(folders.MESSAGES), svc.MESSAGES.nothing_to_change]) assert.doesNotMatch(m, /[—;]/, m);
    assert.equal(svc.MESSAGES.nothing_to_change, 'Nothing to change.');
  });

  it('the library kinds agree with reportAssetService', () => {
    assert.deepStrictEqual(folders.LISTED_KINDS, svc.LISTED_KINDS);
  });

  it('cleanFolderName: control characters to spaces, trimmed, cut to 60, else empty', () => {
    assert.equal(folders.cleanFolderName('  Client\tlogos\n '), 'Client logos');
    assert.equal(folders.cleanFolderName('x'.repeat(80)).length, 60);
    assert.equal(folders.cleanFolderName(`${'a'.repeat(59)}   b`), 'a'.repeat(59), 'trimmed again after the cut');
    for (const bad of ['', '   ', '\u0000\u0007', null, undefined, 42, {}, ['a']]) assert.equal(folders.cleanFolderName(bad), '', String(bad));
  });

  it('serializeFolder: { id, name, createdAt }', () => {
    const id = new mongoose.Types.ObjectId();
    const at = new Date('2026-12-20T10:00:00Z');
    assert.deepStrictEqual(folders.serializeFolder({ _id: id, name: 'Logos', createdAt: at, workspaceId: WS }), { id: String(id), name: 'Logos', createdAt: at.toISOString() });
    assert.deepStrictEqual(folders.serializeFolder({ _id: id }), { id: String(id), name: '', createdAt: null });
  });

  it('serializeAsset carries folderId last: a string, or null', () => {
    const fid = new mongoose.Types.ObjectId();
    const base = { assetId: svc.newAssetId(), name: 'a', mime: 'image/png', size: 1, width: 1, height: 1, kind: 'upload', createdAt: new Date() };
    const out = svc.serializeAsset({ ...base, folderId: fid });
    assert.equal(out.folderId, String(fid));
    assert.deepStrictEqual(Object.keys(out), ['id', 'url', 'name', 'mime', 'size', 'width', 'height', 'kind', 'createdAt', 'folderId']);
    assert.equal(svc.serializeAsset({ ...base, folderId: null }).folderId, null);
    assert.equal(svc.serializeAsset(base).folderId, null, 'a row stored before folders existed');
  });

  it('the models: a folder has workspaceId (required) and name, createdAt only, the list index; an image has folderId', () => {
    assert.ok(ReportAssetFolder.schema.path('workspaceId').isRequired);
    assert.deepStrictEqual(Object.keys(ReportAssetFolder.schema.paths).sort(), ['__v', '_id', 'createdAt', 'name', 'workspaceId']);
    const idx = ReportAssetFolder.schema.indexes().map(([fields]) => JSON.stringify(fields));
    assert.ok(idx.includes('{"workspaceId":1,"createdAt":1}'));
    const fp = ReportAsset.schema.path('folderId');
    assert.equal(fp.instance, 'ObjectId');
    assert.equal(fp.options.ref, 'ReportAssetFolder');
    assert.equal(fp.options.default, null);
  });
});

// ─── Wiring ──────────────────────────────────────────────────────

describe('folders: wiring', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'workspaceRoutes.js'), 'utf8');
  const routeLine = (method, p) => src.split('\n').find((l) => l.startsWith(`router.${method}('/:workspaceNumber${p}',`));

  it('routes: list analysis:read, writes analysis:use, no credit or feature gate', () => {
    const expected = [
      ['get', '/report-assets/folders', "rwr, rp('analysis', 'read'), reportAssetController.listFolders);"],
      ['post', '/report-assets/folders', "rwr, rp('analysis', 'use'), reportAssetController.createFolder);"],
      ['patch', '/report-assets/folders/:folderId', "rwr, rp('analysis', 'use'), reportAssetController.renameFolder);"],
      ['delete', '/report-assets/folders/:folderId', "rwr, rp('analysis', 'use'), reportAssetController.deleteFolder);"],
      ['patch', '/report-assets/:assetId', "rwr, rp('analysis', 'use'), reportAssetController.renameAsset);"],
    ];
    for (const [method, p, chain] of expected) {
      const line = routeLine(method, p);
      assert.ok(line, `${method} ${p} is registered`);
      assert.ok(line.includes(chain), line);
      assert.doesNotMatch(line, /\brc\(|\brf\(/, line);
    }
  });

  it('the router registers the folder routes before every report-assets/:assetId route, with their handlers last', () => {
    const router = require('../src/routes/workspaceRoutes');
    const index = (method, p) => router.stack.findIndex((l) => l.route && l.route.path === `/:workspaceNumber${p}` && l.route.methods[method]);
    const folderRoutes = [
      ['get', '/report-assets/folders', controller.listFolders],
      ['post', '/report-assets/folders', controller.createFolder],
      ['patch', '/report-assets/folders/:folderId', controller.renameFolder],
      ['delete', '/report-assets/folders/:folderId', controller.deleteFolder],
    ];
    const firstAssetRoute = Math.min(index('patch', '/report-assets/:assetId'), index('delete', '/report-assets/:assetId'));
    assert.ok(firstAssetRoute > 0);
    for (const [method, p, handler] of folderRoutes) {
      const i = index(method, p);
      assert.ok(i >= 0, `${method} ${p}`);
      assert.ok(i < firstAssetRoute, `${method} ${p} comes before the :assetId routes`);
      const stack = router.stack[i].route.stack.map((s) => s.handle);
      assert.equal(stack[stack.length - 1], handler);
      assert.ok(!stack.includes(controller.uploadBody), 'no raw parser on the folder routes');
    }
  });

  it('the global limiter counts folder calls in the general per-user bucket (not skipped, not a protected bucket)', () => {
    const { skip, bucketFor } = require('../src/middleware/apiRateLimit');
    const jwt = require('jsonwebtoken');
    const secret = 'test-secret-for-folders';
    const token = jwt.sign({ userId: String(USER) }, secret, { algorithm: 'HS256', expiresIn: 60 });
    for (const [method, url] of [
      ['GET', '/api/workspace/7/report-assets/folders'],
      ['POST', '/api/workspace/7/report-assets/folders'],
      ['PATCH', `/api/workspace/7/report-assets/folders/${new mongoose.Types.ObjectId()}`],
      ['DELETE', `/api/workspace/7/report-assets/folders/${new mongoose.Types.ObjectId()}`],
    ]) {
      const r = { method, originalUrl: url, headers: { authorization: `Bearer ${token}` }, ip: '203.0.113.9' };
      assert.equal(skip(r), false, url);
      // rateLimitIdentity memoises on req: seed it with the verified identity.
      require('../src/middleware/apiRateLimit').rateLimitIdentity(r, secret);
      assert.equal(bucketFor(r), 'general', url);
    }
  });

  it('folderId is not an ObjectId param of the validator: a malformed id answers 404 folder_not_found, not 400', () => {
    const { ID_PARAMS } = require('../src/middleware/validateIdParams');
    assert.ok(!ID_PARAMS.includes('folderId'));
  });

  it('workspace deletion covers the folders; keepReferencedAssets unfiles the images it moves', () => {
    const deletion = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'deletionService.js'), 'utf8');
    assert.match(deletion, /_del\(counts, 'reportAssetFolders', ReportAssetFolder, \{ workspaceId \}\)/);
    const service = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'reportAssetService.js'), 'utf8');
    assert.match(service, /\$set: \{ workspaceId: null, organizationId: orgId, folderId: null \}/);
  });
});

// ─── Real database ───────────────────────────────────────────────

let audits;
const realFromReq = auditService.fromReq;
const realFindFolder = folders.findFolder;

before(async () => {
  await connect();
  await Promise.all([ReportAsset.init(), ReportAssetFolder.init()]);
});
after(async () => {
  await disconnect();
});
beforeEach(async () => {
  await clear();
  audits = [];
  auditService.fromReq = (_req, entry) => {
    audits.push(entry);
  };
});
afterEach(() => {
  auditService.fromReq = realFromReq;
  folders.findFolder = realFindFolder;
});

describe('folders: create, list, rename, delete', () => {
  it('create and list: oldest first, cleaned names, duplicates allowed, other workspaces see nothing', async () => {
    const a = await folders.createFolder(WS, '  Client logos ');
    const b = await folders.createFolder(WS, 'Covers');
    const c = await folders.createFolder(WS, 'Covers');
    await folders.createFolder(OTHER_WS, 'Theirs');
    assert.equal(a.name, 'Client logos');
    assert.match(a.id, /^[a-f0-9]{24}$/);
    assert.ok(!Number.isNaN(Date.parse(a.createdAt)));
    assert.deepStrictEqual(Object.keys(a), ['id', 'name', 'createdAt']);
    const list = await folders.listFolders(WS);
    assert.deepStrictEqual(list.map((f) => f.id), [a.id, b.id, c.id]);
    assert.deepStrictEqual(list.map((f) => f.name), ['Client logos', 'Covers', 'Covers']);
    assert.deepStrictEqual((await folders.listFolders(OTHER_WS)).map((f) => f.name), ['Theirs']);
    assert.deepStrictEqual(await folders.listFolders('nope'), []);
    assert.equal((await folders.createFolder(WS, 'y'.repeat(200))).name.length, 60);
  });

  it('bad names: 400 bad_folder_name, nothing stored', async () => {
    for (const bad of ['', '   ', '\u0007\n', null, undefined, 42, { name: 'x' }]) {
      await rejectsCode(folders.createFolder(WS, bad), 400, 'bad_folder_name', 'Give the folder a name.');
    }
    assert.equal(await ReportAssetFolder.countDocuments({}), 0);
    await rejectsCode(folders.createFolder('nope', 'A'), 400, 'bad_request');
  });

  it('the 50 cap: 409 folder_cap; two racing creates at 49 leave exactly 50', async () => {
    await ReportAssetFolder.insertMany(Array.from({ length: 49 }, (_, i) => ({ workspaceId: WS, name: `F${i}` })));
    const results = await Promise.allSettled([folders.createFolder(WS, 'Race A'), folders.createFolder(WS, 'Race B')]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, JSON.stringify(results.map((r) => r.status)));
    const refused = results.find((r) => r.status === 'rejected').reason;
    assert.deepStrictEqual([refused.status, refused.code, refused.message], [409, 'folder_cap', 'This workspace has reached 50 folders. Delete one to add another.']);
    assert.equal(await ReportAssetFolder.countDocuments({ workspaceId: WS }), 50);
    await rejectsCode(folders.createFolder(WS, 'One more'), 409, 'folder_cap');
    assert.equal((await folders.listFolders(WS)).length, 50);
    // Another workspace has its own 50.
    assert.ok((await folders.createFolder(OTHER_WS, 'Fine')).id);
    // Deleting one makes room.
    const first = (await folders.listFolders(WS))[0];
    await folders.deleteFolder(WS, first.id);
    assert.ok((await folders.createFolder(WS, 'Now fits')).id);
  });

  it('rename: cleaned; 400 bad_folder_name; 404 folder_not_found for malformed, unknown and another workspace\'s folder', async () => {
    const f = await folders.createFolder(WS, 'Old');
    const theirs = await folders.createFolder(OTHER_WS, 'Theirs');
    const renamed = await folders.renameFolder(WS, f.id, '  New\tname ');
    assert.deepStrictEqual([renamed.id, renamed.name, renamed.createdAt], [f.id, 'New name', f.createdAt]);
    assert.equal((await folders.listFolders(WS))[0].name, 'New name');
    for (const bad of ['', '  ', null, 7]) await rejectsCode(folders.renameFolder(WS, f.id, bad), 400, 'bad_folder_name');
    for (const id of ['nope', '', null, 'z'.repeat(24), `${f.id}0`, String(new mongoose.Types.ObjectId()), { _bsontype: 'ObjectId' }]) {
      await rejectsCode(folders.renameFolder(WS, id, 'X'), 404, 'folder_not_found', 'This folder is no longer there.');
    }
    await rejectsCode(folders.renameFolder(WS, theirs.id, 'Mine now'), 404, 'folder_not_found');
    assert.equal((await folders.listFolders(OTHER_WS))[0].name, 'Theirs');
  });

  it('delete: the images stay in the library and go back to the top (listed and hidden); other folders and workspaces untouched', async () => {
    const f = await folders.createFolder(WS, 'Logos');
    const keep = await folders.createFolder(WS, 'Covers');
    const theirs = await folders.createFolder(OTHER_WS, 'Theirs');
    const fid = new mongoose.Types.ObjectId(f.id);
    const inF = [row({ folderId: fid }), row({ folderId: fid, kind: 'figma' }), row({ folderId: fid, hiddenAt: new Date() })];
    const inKeep = row({ folderId: new mongoose.Types.ObjectId(keep.id) });
    const otherWs = row({ workspaceId: OTHER_WS, folderId: new mongoose.Types.ObjectId(theirs.id) });
    await ReportAsset.collection.insertMany([...inF, inKeep, otherWs]);

    assert.deepStrictEqual(await folders.deleteFolder(WS, f.id), { moved: 2 }, 'two library images moved out (the hidden one is not in the library)');
    for (const r of inF) assert.equal(await folderOf(r.assetId), null, 'unfiled');
    assert.equal(await ReportAsset.countDocuments({ workspaceId: WS }), 4, 'no image deleted');
    assert.equal(await folderOf(inKeep.assetId), keep.id);
    assert.equal(await folderOf(otherWs.assetId), theirs.id);
    assert.deepStrictEqual((await folders.listFolders(WS)).map((x) => x.id), [keep.id]);
    assert.deepStrictEqual((await svc.listAssets(WS)).filter((a) => a.folderId === null).length, 2);

    // Gone now: 404, as for malformed, unknown and another workspace's folder.
    await rejectsCode(folders.deleteFolder(WS, f.id), 404, 'folder_not_found');
    for (const id of ['nope', null, String(new mongoose.Types.ObjectId())]) await rejectsCode(folders.deleteFolder(WS, id), 404, 'folder_not_found');
    await rejectsCode(folders.deleteFolder(WS, theirs.id), 404, 'folder_not_found');
    assert.equal(await folderOf(otherWs.assetId), theirs.id, 'another workspace\'s images are never touched');
  });

  it('delete again after a failed unfile cleans up the images left in the gone folder', async () => {
    const goneId = new mongoose.Types.ObjectId();
    const dangling = row({ folderId: goneId });
    await ReportAsset.collection.insertOne(dangling);
    await rejectsCode(folders.deleteFolder(WS, String(goneId)), 404, 'folder_not_found');
    assert.equal(await folderOf(dangling.assetId), null);
  });

  it('findFolder: this workspace\'s folder only', async () => {
    const f = await folders.createFolder(WS, 'Mine');
    assert.equal(String((await folders.findFolder(WS, f.id))._id), f.id);
    assert.equal(String((await folders.findFolder(WS, new mongoose.Types.ObjectId(f.id)))._id), f.id, 'an ObjectId works too');
    assert.equal(await folders.findFolder(OTHER_WS, f.id), null);
    for (const bad of ['nope', '', null, undefined, 5, {}, { _bsontype: 'ObjectId', id: 'x' }]) assert.equal(await folders.findFolder(WS, bad), null, String(bad));
  });
});

describe('folders: moving images (PATCH report-assets/:assetId)', () => {
  it('moves into a folder, between folders and out of it (null or empty); the list shows folderId', async () => {
    const a = await upload({ name: 'Logo' });
    assert.equal(a.folderId, null);
    const f1 = await folders.createFolder(WS, 'Logos');
    const f2 = await folders.createFolder(WS, 'Covers');
    const moved = await svc.updateAsset(WS, a.id, { folderId: f1.id });
    assert.deepStrictEqual([moved.id, moved.name, moved.folderId], [a.id, 'Logo', f1.id]);
    assert.equal((await svc.listAssets(WS))[0].folderId, f1.id);
    assert.equal((await svc.updateAsset(WS, a.id, { folderId: f2.id })).folderId, f2.id);
    assert.equal((await svc.updateAsset(WS, a.id, { folderId: null })).folderId, null);
    await svc.updateAsset(WS, a.id, { folderId: f1.id });
    assert.equal((await svc.updateAsset(WS, a.id, { folderId: '' })).folderId, null);
    assert.equal(await folderOf(a.id), null);
  });

  it('name and folderId together; a bad name changes nothing', async () => {
    const a = await upload({ name: 'Old' });
    const f = await folders.createFolder(WS, 'Logos');
    const both = await svc.updateAsset(WS, a.id, { name: ' New ', folderId: f.id });
    assert.deepStrictEqual([both.name, both.folderId], ['New', f.id]);
    await rejectsCode(svc.updateAsset(WS, a.id, { name: '  ', folderId: null }), 400, 'bad_name', 'Give the image a name.');
    const r = await stored(a.id);
    assert.deepStrictEqual([r.name, String(r.folderId)], ['New', f.id], 'nothing written');
  });

  it('nothing to change: 400 bad_request', async () => {
    const a = await upload();
    for (const changes of [{}, undefined, null]) await rejectsCode(svc.updateAsset(WS, a.id, changes), 400, 'bad_request', 'Nothing to change.');
  });

  it('another workspace\'s folder, an unknown or malformed one: 404 folder_not_found, the image stays where it was', async () => {
    const a = await upload();
    const mine = await folders.createFolder(WS, 'Mine');
    await svc.updateAsset(WS, a.id, { folderId: mine.id });
    const theirs = await folders.createFolder(OTHER_WS, 'Theirs');
    for (const id of [theirs.id, String(new mongoose.Types.ObjectId()), 'nope', 42, { _bsontype: 'ObjectId' }, ['x']]) {
      await rejectsCode(svc.updateAsset(WS, a.id, { folderId: id }), 404, 'folder_not_found', 'This folder is no longer there.');
    }
    assert.equal(await folderOf(a.id), mine.id);
  });

  it('only library images move: another workspace\'s, a removed one, a PDF page or a brand logo answer 404 not_found', async () => {
    const f = await folders.createFolder(WS, 'Logos');
    const theirs = await svc.uploadAsset({ workspaceId: OTHER_WS, bytes: png(), mime: 'image/png' });
    await rejectsCode(svc.updateAsset(WS, theirs.id, { folderId: f.id }), 404, 'not_found');
    const removed = await upload();
    await svc.removeAsset(WS, removed.id);
    await rejectsCode(svc.updateAsset(WS, removed.id, { folderId: f.id }), 404, 'not_found');
    const page = row({ kind: 'page', hiddenAt: new Date() });
    const brand = row({ kind: 'brand', workspaceId: null });
    await ReportAsset.collection.insertMany([page, brand]);
    await rejectsCode(svc.updateAsset(WS, page.assetId, { folderId: f.id }), 404, 'not_found');
    await rejectsCode(svc.updateAsset(WS, brand.assetId, { folderId: f.id }), 404, 'not_found');
    await rejectsCode(svc.updateAsset(WS, 'bad', { folderId: f.id }), 404, 'not_found');
    for (const r of [page, brand]) assert.equal(await folderOf(r.assetId), null);
  });

  it('a folder deleted while the image moves into it: the image goes back to the top and the request gets 404', async () => {
    const a = await upload();
    const f = await folders.createFolder(WS, 'Short lived');
    let calls = 0;
    folders.findFolder = async (ws, id) => {
      calls += 1;
      const found = await realFindFolder(ws, id);
      // The other tab deletes the folder right after this request checked it.
      if (calls === 1) await folders.deleteFolder(WS, f.id);
      return found;
    };
    await rejectsCode(svc.updateAsset(WS, a.id, { folderId: f.id }), 404, 'folder_not_found');
    assert.equal(await folderOf(a.id), null);
  });

  it('renameAsset still renames (and keeps the folder)', async () => {
    const a = await upload({ name: 'Old' });
    const f = await folders.createFolder(WS, 'Logos');
    await svc.updateAsset(WS, a.id, { folderId: f.id });
    const r = await svc.renameAsset(WS, a.id, 'Cover');
    assert.deepStrictEqual([r.name, r.folderId], ['Cover', f.id]);
    await rejectsCode(svc.renameAsset(WS, a.id, ''), 400, 'bad_name');
    await rejectsCode(svc.renameAsset(WS, a.id, undefined), 400, 'bad_name');
  });
});

describe('folders: uploading into a folder (POST report-assets?folderId=)', () => {
  it('a folder of this workspace files the upload', async () => {
    const f = await folders.createFolder(WS, 'Logos');
    const a = await upload({ folderId: f.id, name: 'Logo' });
    assert.equal(a.folderId, f.id);
    assert.equal(await folderOf(a.id), f.id);
    assert.equal((await svc.listAssets(WS))[0].folderId, f.id);
  });

  it('an unknown, malformed or other workspace\'s folder is ignored: stored at the top, no error', async () => {
    const theirs = await folders.createFolder(OTHER_WS, 'Theirs');
    const gone = await folders.createFolder(WS, 'Gone');
    await folders.deleteFolder(WS, gone.id);
    for (const folderId of [theirs.id, gone.id, String(new mongoose.Types.ObjectId()), 'nope', '', null, undefined]) {
      const a = await upload({ folderId });
      assert.equal(a.folderId, null, String(folderId));
      assert.equal(await folderOf(a.id), null);
    }
  });

  it('a folder deleted while the image is stored: the image lands at the top, no error', async () => {
    const f = await folders.createFolder(WS, 'Short lived');
    let calls = 0;
    folders.findFolder = async (ws, id) => {
      calls += 1;
      const found = await realFindFolder(ws, id);
      if (calls === 1) await folders.deleteFolder(WS, f.id);
      return found;
    };
    const a = await upload({ folderId: f.id });
    assert.equal(a.folderId, null);
    assert.equal(await folderOf(a.id), null);
  });
});

describe('folders: through the controller', () => {
  it('GET { folders }, POST 201 { folder } + audit, PATCH { folder }, DELETE 204 + audit', async () => {
    const created = mkRes();
    await controller.createFolder(req({ body: { name: ' Logos ' } }), created);
    assert.equal(created.statusCode, 201);
    const folder = created.body.folder;
    assert.equal(folder.name, 'Logos');
    assert.deepStrictEqual(audits, [{ action: 'report.asset_folder_create', resourceId: folder.id, meta: { name: 'Logos' } }]);

    const listed = mkRes();
    await controller.listFolders(req(), listed);
    assert.deepStrictEqual([listed.statusCode, listed.body], [200, { folders: [folder] }]);

    const renamed = mkRes();
    await controller.renameFolder(req({ params: { folderId: folder.id }, body: { name: 'Brand' } }), renamed);
    assert.deepStrictEqual([renamed.statusCode, renamed.body.folder.name], [200, 'Brand']);

    const a = await upload();
    await svc.updateAsset(WS, a.id, { folderId: folder.id });
    const deleted = mkRes();
    await controller.deleteFolder(req({ params: { folderId: folder.id } }), deleted);
    assert.deepStrictEqual([deleted.statusCode, deleted.ended, deleted.body], [204, true, undefined]);
    assert.deepStrictEqual(audits[1], { action: 'report.asset_folder_delete', resourceId: folder.id, meta: { moved: 1 } });
    assert.equal(await folderOf(a.id), null);
  });

  it('error bodies: 400 bad_folder_name, 404 folder_not_found, 409 folder_cap', async () => {
    const empty = mkRes();
    await controller.createFolder(req({ body: { name: '' } }), empty);
    assert.deepStrictEqual([empty.statusCode, empty.body], [400, { error: 'Give the folder a name.', code: 'bad_folder_name' }]);
    const noBody = mkRes();
    await controller.createFolder(req({ body: undefined }), noBody);
    assert.equal(noBody.statusCode, 400);
    for (const handler of [controller.renameFolder, controller.deleteFolder]) {
      const missing = mkRes();
      await handler(req({ params: { folderId: 'nope' }, body: { name: 'x' } }), missing);
      assert.deepStrictEqual([missing.statusCode, missing.body], [404, { error: 'This folder is no longer there.', code: 'folder_not_found' }]);
    }
    await ReportAssetFolder.insertMany(Array.from({ length: 50 }, () => ({ workspaceId: WS, name: 'F' })));
    const capped = mkRes();
    await controller.createFolder(req({ body: { name: 'One more' } }), capped);
    assert.deepStrictEqual([capped.statusCode, capped.body.code], [409, 'folder_cap']);
    assert.equal(audits.length, 0, 'refused writes are not audited');
  });

  it('PATCH asset: { folderId } moves, { folderId: null } unfiles, both keys, {} is 400 bad_request, another workspace\'s folder 404', async () => {
    const a = await upload({ name: 'Old' });
    const f = await folders.createFolder(WS, 'Logos');
    const theirs = await folders.createFolder(OTHER_WS, 'Theirs');
    const patch = async (body) => {
      const res = mkRes();
      await controller.renameAsset(req({ params: { assetId: a.id }, body }), res);
      return res;
    };
    const moved = await patch({ folderId: f.id });
    assert.deepStrictEqual([moved.statusCode, moved.body.asset.folderId], [200, f.id]);
    const out = await patch({ folderId: null });
    assert.equal(out.body.asset.folderId, null);
    const both = await patch({ name: 'Cover', folderId: f.id });
    assert.deepStrictEqual([both.body.asset.name, both.body.asset.folderId], ['Cover', f.id]);
    const nothing = await patch({});
    assert.deepStrictEqual([nothing.statusCode, nothing.body], [400, { error: 'Nothing to change.', code: 'bad_request' }]);
    const other = await patch({ kind: 'brand', workspaceId: String(OTHER_WS) });
    assert.equal(other.statusCode, 400, 'unknown keys only: nothing to change');
    const foreign = await patch({ folderId: theirs.id });
    assert.deepStrictEqual([foreign.statusCode, foreign.body.code], [404, 'folder_not_found']);
    const name = await patch({ name: 'Renamed' });
    assert.deepStrictEqual([name.body.asset.name, name.body.asset.folderId], ['Renamed', f.id], 'a rename keeps the folder');
  });

  it('POST upload forwards ?folderId= (and ignores an unknown one)', async () => {
    const f = await folders.createFolder(WS, 'Logos');
    const send = async (query) => {
      const res = mkRes();
      await controller.uploadAsset(req({ body: png(), headers: { 'content-type': 'image/png' }, query }), res);
      assert.equal(res.statusCode, 201);
      return res.body.asset;
    };
    assert.equal((await send({ name: 'In', folderId: f.id })).folderId, f.id);
    assert.equal((await send({ name: 'Arr', folderId: [f.id, 'x'] })).folderId, f.id, 'the first value of a repeated parameter');
    assert.equal((await send({ folderId: String(new mongoose.Types.ObjectId()) })).folderId, null);
    assert.equal((await send({})).folderId, null);
  });
});

describe('folders: workspace deletion', () => {
  it('keepReferencedAssets unfiles the images it moves to the org', async () => {
    const Workspace = require('../src/models/Workspace');
    const ReportDesign = require('../src/models/ReportDesign');
    await Workspace.collection.insertMany([
      { _id: WS, name: 'A', organizationId: ORG, workspaceNumber: 9501 },
      { _id: OTHER_WS, name: 'B', organizationId: ORG, workspaceNumber: 9502 },
    ]);
    const f = await folders.createFolder(WS, 'Logos');
    const used = row({ folderId: new mongoose.Types.ObjectId(f.id) });
    await ReportAsset.collection.insertOne(used);
    await ReportDesign.collection.insertOne({ workspaceId: OTHER_WS, name: 'B report', doc: { schemaVersion: 1, pages: [], params: { clientLogo: used.assetId } } });
    assert.deepStrictEqual(await svc.keepReferencedAssets(WS), { kept: 1 });
    const r = await stored(used.assetId);
    assert.deepStrictEqual([r.workspaceId, String(r.organizationId), r.folderId], [null, String(ORG), null]);
  });

  it('deleteWorkspaceData deletes the workspace\'s folders and images (another workspace keeps its own)', async () => {
    const Workspace = require('../src/models/Workspace');
    const deletion = require('../src/services/deletionService');
    const orgTeardown = require('../src/services/orgTeardown');
    const realTeardown = orgTeardown.teardownWorkspace;
    orgTeardown.teardownWorkspace = async () => ({ ok: true, steps: [] });
    try {
      await Workspace.collection.insertMany([
        { _id: WS, name: 'A', organizationId: ORG, workspaceNumber: 9503 },
        { _id: OTHER_WS, name: 'B', organizationId: ORG, workspaceNumber: 9504 },
      ]);
      const f = await folders.createFolder(WS, 'Logos');
      await folders.createFolder(WS, 'Covers');
      const theirs = await folders.createFolder(OTHER_WS, 'Theirs');
      await ReportAsset.collection.insertOne(row({ folderId: new mongoose.Types.ObjectId(f.id) }));
      const counts = await deletion.deleteWorkspaceData(WS);
      assert.ok(!counts.errors, JSON.stringify(counts.errors));
      assert.equal(counts.reportAssetFolders, 2);
      assert.equal(await ReportAssetFolder.countDocuments({ workspaceId: WS }), 0);
      assert.equal(await ReportAsset.countDocuments({ workspaceId: WS }), 0);
      assert.deepStrictEqual((await folders.listFolders(OTHER_WS)).map((x) => x.id), [theirs.id]);
      assert.equal(await Workspace.countDocuments({ _id: WS }), 0);
    } finally {
      orgTeardown.teardownWorkspace = realTeardown;
    }
  });
});
