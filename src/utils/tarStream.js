/**
 * Streaming tar.gz writer (wl-fix LIFE-7). Same POSIX ustar format as
 * utils/tar.js, but each entry is written to a zlib.createGzip() stream as it
 * is produced, so an export never holds the whole archive in memory and never
 * blocks the event loop with gzipSync.
 *
 *   const w = createTarGzWriter(res);   // any Writable (an HTTP response)
 *   await w.add('a/b.json', '{...}');   // string or Buffer; waits on backpressure
 *   await w.finish();                   // end-of-archive blocks + gzip flush
 *
 * One entry is still materialised at a time (the ustar header needs its
 * size), so callers keep individual entries bounded (exportService splits
 * large collections into parts).
 */

const zlib = require('zlib');

const BLOCK = 512;

function writeOctal(buf, value, offset, len) {
  const s = value.toString(8);
  if (s.length > len - 1) {
    throw new Error(`tar: numeric field overflow (${value} needs ${s.length} octal digits, field holds ${len - 1})`);
  }
  buf.write(s.padStart(len - 1, '0') + '\0', offset, len, 'ascii');
}

/** ustar (prefix, name) split on a `/` boundary (name <= 100, prefix <= 155 bytes). */
function splitName(fullName) {
  if (Buffer.byteLength(fullName, 'utf8') <= 100) return { name: fullName, prefix: '' };
  const parts = fullName.split('/');
  for (let i = 1; i < parts.length; i++) {
    const name = parts.slice(i).join('/');
    const prefix = parts.slice(0, i).join('/');
    if (Buffer.byteLength(name, 'utf8') <= 100 && Buffer.byteLength(prefix, 'utf8') <= 155) {
      return { name, prefix };
    }
  }
  throw new Error(`tar: path too long for ustar (>255 bytes or a single component >100): ${fullName}`);
}

function buildHeader(fullName, size, mtime) {
  const { name, prefix } = splitName(fullName);
  const buf = Buffer.alloc(BLOCK, 0);
  Buffer.from(name, 'utf8').copy(buf, 0);
  writeOctal(buf, 0o644, 100, 8);
  writeOctal(buf, 0, 108, 8);
  writeOctal(buf, 0, 116, 8);
  writeOctal(buf, size, 124, 12);
  writeOctal(buf, mtime, 136, 12);
  buf.write('        ', 148, 8, 'ascii');
  buf.write('0', 156, 1, 'ascii');
  buf.write('ustar\0', 257, 6, 'ascii');
  buf.write('00', 263, 2, 'ascii');
  if (prefix) Buffer.from(prefix, 'utf8').copy(buf, 345);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += buf[i];
  buf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return buf;
}

/**
 * @param {import('stream').Writable} out
 * @param {{ mtime?: number }} [opts]
 */
function createTarGzWriter(out, { mtime = Math.floor(Date.now() / 1000) } = {}) {
  const gzip = zlib.createGzip();
  gzip.pipe(out);
  let failed = null;
  gzip.on('error', (err) => { failed = failed || err; });
  if (out && typeof out.on === 'function') out.on('error', (err) => { failed = failed || err; });

  let bytes = 0;
  let entries = 0;

  function write(chunk) {
    if (failed) return Promise.reject(failed);
    bytes += chunk.length;
    if (gzip.write(chunk)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onDrain = () => { cleanup(); resolve(); };
      const onError = (err) => { cleanup(); reject(err); };
      const onClose = () => { cleanup(); reject(failed || new Error('export stream closed')); };
      const cleanup = () => {
        gzip.off('drain', onDrain);
        gzip.off('error', onError);
        if (out && typeof out.off === 'function') out.off('close', onClose);
      };
      gzip.on('drain', onDrain);
      gzip.on('error', onError);
      if (out && typeof out.on === 'function') out.on('close', onClose);
    });
  }

  return {
    async add(name, data) {
      const body = Buffer.isBuffer(data) ? data : Buffer.from(data ?? '', 'utf8');
      await write(buildHeader(name, body.length, mtime));
      if (body.length) await write(body);
      const pad = (BLOCK - (body.length % BLOCK)) % BLOCK;
      if (pad) await write(Buffer.alloc(pad, 0));
      entries++;
    },
    async finish() {
      await write(Buffer.alloc(BLOCK * 2, 0));
      await new Promise((resolve, reject) => {
        gzip.once('error', reject);
        gzip.end(resolve);
      });
      return { entries, bytes };
    },
    /** Abort mid-stream (the response is then incomplete, so it is destroyed). */
    abort(err) {
      failed = failed || err || new Error('export aborted');
      gzip.destroy(failed);
      if (out && typeof out.destroy === 'function') out.destroy(failed);
    },
    get entries() { return entries; },
  };
}

module.exports = { createTarGzWriter, buildHeader, splitName };
