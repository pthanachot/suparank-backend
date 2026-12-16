/**
 * AI Visits zip writer and plugin zip (aiv/SPEC.md D14, section 6).
 *
 * Writes archives with services/aiVisits/zip.js and reads them back with a
 * tiny independent reader (end record -> central directory -> local headers,
 * inflateRawSync), checking every CRC-32. Also: the CRC table against known
 * values and zlib.crc32 when Node has it, PHP single-quote escaping, and the
 * generated aivt-config.php inside the plugin zip.
 *
 *   node --test tests/aiVisitsZip.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const fs = require('fs');

const zip = require('../src/services/aiVisits/zip');

/** A minimal zip reader: { name -> { data, method, crc, externalAttrs } } plus the entry order. */
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, 'end of central directory found');
  const total = buf.readUInt16LE(eocd + 10);
  assert.equal(buf.readUInt16LE(eocd + 8), total, 'entries on this disk = total');
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  assert.equal(cdOffset + cdSize, eocd, 'central directory ends at the end record');
  const out = new Map();
  const order = [];
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, 'central header signature');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const externalAttrs = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    assert.ok(flags & 0x0800, 'UTF-8 name flag');
    // Local header must agree with the central one.
    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, 'local header signature');
    assert.equal(buf.readUInt16LE(localOffset + 8), method);
    assert.equal(buf.readUInt32LE(localOffset + 14), crc);
    assert.equal(buf.readUInt32LE(localOffset + 18), compSize);
    assert.equal(buf.readUInt32LE(localOffset + 22), size);
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    assert.equal(buf.subarray(localOffset + 30, localOffset + 30 + lNameLen).toString('utf8'), name);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    let data;
    if (method === 8) data = zlib.inflateRawSync(raw);
    else if (method === 0) data = Buffer.from(raw);
    else assert.fail(`unexpected method ${method}`);
    assert.equal(data.length, size, `${name}: size`);
    assert.equal(zip._crc32Table(data), crc, `${name}: CRC-32 matches`);
    out.set(name, { data, method, crc, externalAttrs });
    order.push(name);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { entries: out, order };
}

test('CRC-32: known values, table and zlib.crc32 agree', () => {
  assert.equal(zip._crc32Table(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(zip._crc32Table(Buffer.alloc(0)), 0);
  assert.equal(zip._crc32Table(Buffer.from('The quick brown fox jumps over the lazy dog')), 0x414fa339);
  const big = Buffer.alloc(100000, 7);
  assert.equal(zip.crc32(big), zip._crc32Table(big));
  if (typeof zlib.crc32 === 'function') assert.equal(zlib.crc32(big) >>> 0, zip._crc32Table(big));
});

test('createZip: stored, deflated, empty, directory and UTF-8 entries read back exactly', () => {
  const text = 'line of text\n'.repeat(500);
  const tiny = 'x';
  const binary = Buffer.from([0, 255, 1, 254, 2, 253, 3]);
  const buf = zip.createZip([
    { name: 'folder/', dir: true },
    { name: 'folder/big.txt', data: text },
    { name: 'folder/tiny.txt', data: tiny },
    { name: 'folder/empty.txt', data: '' },
    { name: 'folder/bin.dat', data: binary },
    { name: 'folder/ünïcode.txt', data: 'héllo' },
  ], { mtime: new Date(2026, 11, 16, 12, 30, 44) });
  const { entries, order } = readZip(buf);
  assert.deepEqual(order, ['folder/', 'folder/big.txt', 'folder/tiny.txt', 'folder/empty.txt', 'folder/bin.dat', 'folder/ünïcode.txt']);
  assert.equal(entries.get('folder/big.txt').data.toString(), text);
  assert.equal(entries.get('folder/big.txt').method, 8, 'compressible data is deflated');
  assert.equal(entries.get('folder/tiny.txt').data.toString(), tiny);
  assert.equal(entries.get('folder/tiny.txt').method, 0, 'data deflate does not shrink is stored');
  assert.equal(entries.get('folder/empty.txt').data.length, 0);
  assert.deepEqual(entries.get('folder/bin.dat').data, binary);
  assert.equal(entries.get('folder/ünïcode.txt').data.toString(), 'héllo');
  const dir = entries.get('folder/');
  assert.equal(dir.data.length, 0);
  assert.ok(dir.externalAttrs & 0x10, 'directory bit');
  assert.equal((dir.externalAttrs >>> 16) & 0o170000, 0o040000, 'unix directory mode');
  assert.equal((entries.get('folder/big.txt').externalAttrs >>> 16) & 0o777, 0o644, 'unix file mode 644');
});

test('DOS date and time are written from the given mtime', () => {
  const buf = zip.createZip([{ name: 'a.txt', data: 'a' }], { mtime: new Date(2026, 11, 16, 12, 30, 44) });
  const time = buf.readUInt16LE(10);
  const date = buf.readUInt16LE(12);
  assert.equal(time >> 11, 12);
  assert.equal((time >> 5) & 0x3f, 30);
  assert.equal((time & 0x1f) * 2, 44);
  assert.equal((date >> 9) + 1980, 2026);
  assert.equal((date >> 5) & 0x0f, 12);
  assert.equal(date & 0x1f, 16);
});

test('PHP single-quoted values: backslashes and quotes escaped, control characters dropped', () => {
  assert.equal(zip.phpSingleQuoted("it's"), "it\\'s");
  assert.equal(zip.phpSingleQuoted('a\\b'), 'a\\\\b');
  assert.equal(zip.phpSingleQuoted("x\\'y"), "x\\\\\\'y");
  assert.equal(zip.phpSingleQuoted('line\nbreak\u0000'), 'linebreak');
  assert.equal(zip.phpSingleQuoted(null), '');
  const php = zip.pluginConfigPhp({ endpoint: "https://a.test/x'", key: 'aiv_sk_abc', tag: 'https://a.test/t.js', publicKey: 'aiv_pk_1' });
  assert.match(php, /^<\?php\ndefined\('ABSPATH'\) \|\| exit;/);
  assert.match(php, /'endpoint' => 'https:\/\/a\.test\/x\\'',/);
  assert.match(php, /'key' => 'aiv_sk_abc',/);
  assert.match(php, /'tag' => 'https:\/\/a\.test\/t\.js',/);
  assert.match(php, /'public_key' => 'aiv_pk_1',/);
  assert.match(php, /return array\(/);
  assert.ok(!/suparank/i.test(php), 'brand neutral');
  assert.ok(!/[–—]/.test(php), 'no en or em dashes');
});

test('plugin zip: ai-visits-tracker/ with the plugin file and the generated config', () => {
  const asset = Buffer.from("<?php\n/*\n * Plugin Name: AI Visits Tracker\n */\ndefined('ABSPATH') || exit;\n");
  const config = { endpoint: 'https://app.agency.test/api/public-ai-visits', key: 'aiv_sk_' + 'A'.repeat(40), tag: 'https://app.agency.test/api/public-ai-visits/t.js', publicKey: 'aiv_pk_' + 'b'.repeat(24) };
  const buf = zip.buildPluginZip(config, { asset });
  const { entries, order } = readZip(buf);
  assert.deepEqual(order, ['ai-visits-tracker/', 'ai-visits-tracker/ai-visits-tracker.php', 'ai-visits-tracker/aivt-config.php']);
  assert.deepEqual(entries.get('ai-visits-tracker/ai-visits-tracker.php').data, asset);
  const php = entries.get('ai-visits-tracker/aivt-config.php').data.toString();
  assert.ok(php.includes(`'key' => '${config.key}'`));
  assert.ok(php.includes(`'public_key' => '${config.publicKey}'`));
  assert.ok(php.includes(`'endpoint' => '${config.endpoint}'`));
  assert.equal(zip.buildPluginZip(config, { asset: null }), null, 'no asset: no zip');
});

test('the real plugin asset (lane C) builds a readable zip when it exists', () => {
  if (!fs.existsSync(zip.PLUGIN_ASSET)) return; // built by lane C
  const buf = zip.buildPluginZip({ endpoint: 'https://x.test/api/public-ai-visits', key: 'aiv_sk_k', tag: 'https://x.test/t.js', publicKey: 'aiv_pk_p' });
  const { entries } = readZip(buf);
  assert.deepEqual(entries.get('ai-visits-tracker/ai-visits-tracker.php').data, fs.readFileSync(zip.PLUGIN_ASSET));
});
