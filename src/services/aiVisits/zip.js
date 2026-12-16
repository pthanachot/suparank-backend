/**
 * AI Visits: a small zip writer and the per-site WordPress plugin zip
 * (aiv/SPEC.md D14 and section 6). No dependency: local file headers, the
 * central directory and the end record, entries deflated with
 * zlib.deflateRawSync (stored when that does not help), CRC-32 by
 * zlib.crc32 when Node has it (20.15+), else a table.
 *
 * The plugin zip is the folder ai-visits-tracker/ with the brand-neutral
 * plugin file (lane C asset assets/ai-visits-tracker.php) and a generated
 * aivt-config.php that holds this site's endpoint, server key, visitor tag
 * address and public key. It is served no-store to managers only.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PLUGIN_SLUG = 'ai-visits-tracker';
const PLUGIN_ASSET = path.join(__dirname, 'assets', `${PLUGIN_SLUG}.php`);

// ─── CRC-32 ───────────────────────────────────────────────────────────────

let CRC_TABLE = null;

function crc32Table(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** CRC-32 (IEEE) of a buffer, as an unsigned 32-bit number. */
function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  return crc32Table(buf);
}

// ─── zip writer ───────────────────────────────────────────────────────────

/** DOS time and date of a JS Date (local fields, 2-second resolution). */
function dosDateTime(d) {
  const year = Math.min(Math.max(d.getFullYear(), 1980), 2107);
  return {
    time: ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | (Math.floor(d.getSeconds() / 2) & 0x1f),
    date: (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f),
  };
}

/**
 * Build a zip archive.
 * @param {{ name: string, data?: Buffer|string, dir?: boolean }[]} entries
 *   names use "/" and no leading slash; a directory name ends with "/"
 * @param {{ mtime?: Date }} [opts]
 * @returns {Buffer}
 */
function createZip(entries, { mtime = new Date() } = {}) {
  const { time, date } = dosDateTime(mtime);
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const isDir = !!entry.dir || entry.name.endsWith('/');
    const name = Buffer.from(isDir && !entry.name.endsWith('/') ? `${entry.name}/` : entry.name, 'utf8');
    if (!name.length || name.length > 0xffff) throw new Error(`zip: bad entry name ${entry.name}`);
    const raw = isDir ? Buffer.alloc(0) : Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
    const crc = isDir ? 0 : crc32(raw);
    let method = 0;
    let body = raw;
    if (raw.length) {
      const deflated = zlib.deflateRawSync(raw, { level: 9 });
      if (deflated.length < raw.length) {
        method = 8;
        body = deflated;
      }
    }
    const flags = 0x0800; // names are UTF-8

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by: UNIX, spec 2.0
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attributes
    // External attributes: UNIX mode in the high 16 bits (+ the DOS directory bit).
    const mode = isDir ? 0o40755 : 0o100644;
    central.writeUInt32LE(((mode << 16) | (isDir ? 0x10 : 0)) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + body.length;
  }
  const cdSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4); // this disk
  end.writeUInt16LE(0, 6); // disk with the central directory
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20); // comment length
  return Buffer.concat([...locals, ...centrals, end]);
}

// ─── plugin ───────────────────────────────────────────────────────────────

/** A PHP single-quoted string literal body: backslash and quote escaped, control characters dropped. */
function phpSingleQuoted(value) {
  // eslint-disable-next-line no-control-regex
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** The generated aivt-config.php of one site. */
function pluginConfigPhp({ endpoint, key, tag, publicKey }) {
  return [
    '<?php',
    "defined('ABSPATH') || exit;",
    '',
    '// AI Visits Tracker settings for this website. Keep this file private:',
    '// it holds the server key. Generated on download.',
    'return array(',
    `  'endpoint' => '${phpSingleQuoted(endpoint)}',`,
    `  'key' => '${phpSingleQuoted(key)}',`,
    `  'tag' => '${phpSingleQuoted(tag)}',`,
    `  'public_key' => '${phpSingleQuoted(publicKey)}',`,
    ');',
    '',
  ].join('\n');
}

/** The plugin file (lane C asset), or null while it is not built. */
function readPluginAsset() {
  try {
    return fs.readFileSync(PLUGIN_ASSET);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * The plugin zip for one site.
 * @param {{ endpoint: string, key: string, tag: string, publicKey: string }} config
 * @returns {Buffer|null} null when the plugin asset is missing
 */
function buildPluginZip(config, { mtime = new Date(), asset = readPluginAsset() } = {}) {
  if (!asset) return null;
  return createZip([
    { name: `${PLUGIN_SLUG}/`, dir: true },
    { name: `${PLUGIN_SLUG}/${PLUGIN_SLUG}.php`, data: asset },
    { name: `${PLUGIN_SLUG}/aivt-config.php`, data: pluginConfigPhp(config) },
  ], { mtime });
}

module.exports = {
  crc32,
  _crc32Table: crc32Table,
  createZip,
  phpSingleQuoted,
  pluginConfigPhp,
  readPluginAsset,
  buildPluginZip,
  PLUGIN_SLUG,
  PLUGIN_ASSET,
};
