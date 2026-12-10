/**
 * wl-fix LIFE-7 (streamed export from cursors, scans in parts), LIFE-14
 * (media bundled with rewritten links, members/invites/domains in the org
 * export), LIFE-3 (org export includes locked content), RBR-14 (neutral
 * manifest).
 *
 * In-memory Mongo; B2 stubbed. The archive is gunzipped and its ustar headers
 * parsed here.
 *   node --test tests/exportStream.test.js
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { PassThrough } = require('stream');
const mongoose = require('mongoose');

const { connect, clear, disconnect } = require('./helpers/memoryMongo');
const Organization = require('../src/models/Organization');
const Workspace = require('../src/models/Workspace');
const Content = require('../src/models/Content');
const AiTracker = require('../src/models/AiTracker');
const AiTrackerScan = require('../src/models/AiTrackerScan');
const OrgMember = require('../src/models/OrgMember');
const Invite = require('../src/models/Invite');
const Domain = require('../src/models/Domain');
const User = require('../src/models/User');
const exportService = require('../src/services/exportService');
const imageStorage = require('../src/services/imageStorage');
const { createTarGzWriter } = require('../src/utils/tarStream');

const { ObjectId } = mongoose.Types;

function untar(buf) {
  const out = new Map();
  let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const name = str(0, 100);
    const prefix = str(345, 500);
    const size = parseInt(str(124, 136).trim(), 8);
    const full = prefix ? `${prefix}/${name}` : name;
    out.set(full, buf.subarray(off + 512, off + 512 + size));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

async function collect(run) {
  const sink = new PassThrough();
  const chunks = [];
  sink.on('data', (c) => chunks.push(c));
  const done = new Promise((r) => sink.on('end', r));
  const result = await run(sink);
  await done;
  return { files: untar(zlib.gunzipSync(Buffer.concat(chunks))), result };
}

const orig = {};
before(async () => { await connect(); });
after(async () => { await disconnect(); });
beforeEach(async () => {
  await clear();
  orig.on = imageStorage.isEnabled; orig.get = imageStorage.getObjectBuffer;
  imageStorage.isEnabled = () => true;
  imageStorage.getObjectBuffer = async (key) => {
    if (key.endsWith('missing.png')) throw new Error('NoSuchKey');
    return Buffer.from(`bytes-of-${key}`);
  };
});
afterEach(() => { imageStorage.isEnabled = orig.on; imageStorage.getObjectBuffer = orig.get; });

async function seed() {
  const ownerId = new ObjectId();
  await User.create({ _id: ownerId, userId: 1, email: 'owner@acme.test', password: 'x', status: 'active', tokenVersion: 0 });
  const org = await Organization.create({ name: 'Acme', slug: 'acme', ownerId, isPersonal: true });
  const ws = await Workspace.create({ workspaceNumber: 3, userId: ownerId, organizationId: org._id, name: 'Client A' });
  const img = `/api/b2-image/images/${ws._id}/1/hero.png`;
  await Content.collection.insertMany([
    { workspaceId: ws._id, userId: ownerId, contentNumber: 1, title: 'Open post', blocks: [{ type: 'h1', text: 'Open post' }, { type: 'img', src: img, alt: 'hero' }, { type: 'img', src: `/api/b2-image/images/${ws._id}/1/missing.png` }, { type: 'img', src: '/api/b2-image/images/someone-else/9/x.png' }] },
    { workspaceId: ws._id, userId: ownerId, contentNumber: 2, title: 'Paid post', locked: true, blocks: [{ type: 'p', text: 'paid body' }] },
  ]);
  const tr = await AiTracker.collection.insertOne({ workspaceId: ws._id, organizationId: org._id, name: 'Brand Watch' });
  const scans = Array.from({ length: exportService.SCAN_PART_SIZE * 2 + 5 }, (_, i) => ({ trackerId: tr.insertedId, startedAt: new Date(2026, 0, 1, 0, i), status: 'completed' }));
  await AiTrackerScan.collection.insertMany(scans);
  await OrgMember.collection.insertOne({ organizationId: org._id, ownerId, userId: ownerId, role: 'editor', status: 'active', accessScope: 'all' });
  await Invite.collection.insertOne({ email: 'new@client.test', organizationId: org._id, role: 'client', accessScope: 'assigned', workspaceIds: [ws._id], tokenHash: 'secret-hash', invitedBy: ownerId, expiresAt: new Date(Date.now() + 86400000) });
  await Domain.collection.insertOne({ organizationId: org._id, hostname: 'app.acme.test', status: 'active', cloudflareId: 'cf-secret' });
  return { org, ws, img };
}

describe('tarStream writer', () => {
  it('writes a valid gzip tar entry by entry', async () => {
    const { files, result } = await collect(async (out) => {
      const w = createTarGzWriter(out);
      await w.add('a.txt', 'hello');
      await w.add('dir/b.bin', Buffer.alloc(1300, 7));
      return w.finish();
    });
    assert.equal(result.entries, 2);
    assert.equal(files.get('a.txt').toString(), 'hello');
    assert.equal(files.get('dir/b.bin').length, 1300);
  });
});

describe('streamWorkspaceArchive', () => {
  it('streams content, scans in parts, bundles media and keeps locked bodies out', async () => {
    const { ws, img } = await seed();
    const { files } = await collect((out) => exportService.streamWorkspaceArchive(ws._id, out, {}));
    const names = [...files.keys()];
    const dir = names.find((n) => n.startsWith('ai-tracker/')).split('/').slice(0, 2).join('/');
    assert.ok(files.has(`${dir}/scans.json`) && files.has(`${dir}/scans-2.json`) && files.has(`${dir}/scans-3.json`));
    const total = ['scans', 'scans-2', 'scans-3'].reduce((n, f) => n + JSON.parse(files.get(`${dir}/${f}.json`)).length, 0);
    assert.equal(total, exportService.SCAN_PART_SIZE * 2 + 5);

    const key = img.replace('/api/b2-image/', '');
    assert.equal(files.get(`media/${key}`).toString(), `bytes-of-${key}`);
    const html = files.get('content/1-open-post.html').toString();
    assert.ok(html.includes(`src="../media/${key}"`), 'link rewritten to the bundled copy');
    assert.ok(html.includes('missing.png'), 'an image that could not be fetched keeps its link');
    assert.ok(!names.some((n) => n.includes('someone-else')), 'never bundles another workspace\'s files');
    assert.ok(!names.some((n) => n.startsWith('content/2-')), 'locked body stays out of the workspace export');

    const m = JSON.parse(files.get('manifest.json'));
    assert.equal(m.generatedBy, 'Data export');
    assert.equal(m.counts.lockedContentExcluded, 1);
  });
});

describe('streamOrgArchive', () => {
  it('includes locked content, members, invites (no token) and domains (no Cloudflare id)', async () => {
    const { org, ws } = await seed();
    const { files } = await collect((out) => exportService.streamOrgArchive(org._id, out, { includeLocked: true }));
    const prefix = [...files.keys()].find((n) => n.startsWith('workspaces/')).split('/').slice(0, 2).join('/');
    assert.ok(files.has(`${prefix}/content/2-paid-post.json`), 'locked content included for the owner');
    const wsManifest = JSON.parse(files.get(`${prefix}/manifest.json`));
    assert.equal(wsManifest.counts.lockedContentIncluded, 1);

    const members = JSON.parse(files.get('members.json'));
    assert.equal(members.organization[0].email, 'owner@acme.test');
    assert.equal(members.invites[0].email, 'new@client.test');
    assert.ok(!files.get('members.json').toString().includes('secret-hash'));
    const domains = files.get('domains.json').toString();
    assert.ok(domains.includes('app.acme.test') && !domains.includes('cf-secret'));

    const m = JSON.parse(files.get('manifest.json'));
    assert.equal(m.generatedBy, 'Data export');
    assert.equal(m.counts.mediaFiles, 1);
    assert.equal(m.mediaNotIncluded.length, 1);
    assert.ok(String(ws._id));
  });
});
