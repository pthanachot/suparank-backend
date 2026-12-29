'use strict';

/**
 * Is this file a small picture that we can show as a logo? By its bytes, never
 * by what the website calls it. Only png, jpeg, webp, gif and ico: an SVG can
 * hold script. Pure.
 *
 *  readImage(bytes) -> { mime, width, height } | null
 *
 * null for anything else, for a picture that is too big, too small (a counting
 * pixel) or not about square, and for one that nobody would see on a white tile
 * (a white logo for dark pages).
 */

const zlib = require('zlib');

const MAX_BYTES = 60 * 1024;
const MIN_SIDE = 16;
const MAX_SIDE = 1024;
const MAX_RATIO = 1.8;
// The share of the picture that must stand out from white.
const MIN_SEEN = 0.02;

const u16 = (b, at) => b.readUInt16LE(at);

function pngSize(b) {
  if (b.length < 45 || b.readUInt32BE(12) !== 0x49484452) return null; // IHDR
  return { mime: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function gifSize(b) {
  return b.length < 14 ? null : { mime: 'image/gif', width: u16(b, 6), height: u16(b, 8) };
}

function jpegSize(b) {
  let at = 2;
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) return null;
    const mark = b[at + 1];
    if (mark === 0xff) { at += 1; continue; }
    // The start of a frame holds the size. C4, C8 and CC are something else.
    if (mark >= 0xc0 && mark <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mark)) return { mime: 'image/jpeg', width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
    const length = b.readUInt16BE(at + 2);
    if (length < 2) return null;
    at += 2 + length;
  }
  return null;
}

function webpSize(b) {
  if (b.length < 30) return null;
  const kind = b.toString('latin1', 12, 16);
  const size = (width, height) => ({ mime: 'image/webp', width, height });
  if (kind === 'VP8X') return size(1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3));
  if (kind === 'VP8 ') return size(u16(b, 26) & 0x3fff, u16(b, 28) & 0x3fff);
  if (kind === 'VP8L') {
    const bits = b.readUInt32LE(21);
    return size((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
  }
  return null;
}

/** The pictures inside an .ico file, the biggest first. */
function icoParts(b) {
  const parts = [];
  const count = u16(b, 4);
  if (count < 1 || count > 64) return parts;
  for (let i = 0; i < count && 22 + i * 16 <= b.length; i += 1) {
    const at = 6 + i * 16;
    const length = b.readUInt32LE(at + 8);
    const start = b.readUInt32LE(at + 12);
    if (length < 40 || start + length > b.length) continue;
    parts.push({ width: b[at] || 256, height: b[at + 1] || 256, bytes: b.subarray(start, start + length) });
  }
  return parts.sort((x, y) => y.width - x.width);
}

const isPng = (b) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a;

/** Counts pixels: does enough of the picture stand out from white? */
function counter() {
  let seen = 0;
  let all = 0;
  return {
    add(r, g, b, alpha) {
      all += 1;
      // What is left of the colour on a white tile.
      const onWhite = (c) => 255 - ((255 - c) * alpha) / 255;
      if (Math.min(onWhite(r), onWhite(g), onWhite(b)) < 225) seen += 1;
    },
    enough: () => all === 0 || seen / all >= MIN_SEEN,
  };
}

/** false: the PNG is empty or white. A kind we do not read (16 bit, interlaced) counts as seen. */
function pngSeen(b) {
  const width = b.readUInt32BE(16);
  const height = b.readUInt32BE(20);
  const [depth, type, , , interlace] = b.subarray(24, 29);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  if (!channels || depth > 8 || interlace || width > MAX_SIDE || height > MAX_SIDE) return true;
  const data = [];
  let palette = null;
  let clear = null;
  for (let at = 8; at + 12 <= b.length;) {
    const length = b.readUInt32BE(at);
    const kind = b.toString('latin1', at + 4, at + 8);
    const body = b.subarray(at + 8, at + 8 + length);
    if (kind === 'IDAT') data.push(body);
    else if (kind === 'PLTE') palette = body;
    else if (kind === 'tRNS') clear = body;
    at += 12 + length;
  }
  const line = Math.ceil((width * channels * depth) / 8);
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(data), { maxOutputLength: (line + 1) * height + 1024 });
  } catch {
    return false; // a broken file shows nothing
  }
  if (raw.length < (line + 1) * height) return false;
  const step = Math.max(1, channels * (depth / 8));
  const count = counter();
  let before = Buffer.alloc(line);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (line + 1)];
    const row = Buffer.from(raw.subarray(y * (line + 1) + 1, (y + 1) * (line + 1)));
    for (let i = 0; i < line; i += 1) {
      const left = i >= step ? row[i - step] : 0;
      const up = before[i];
      const corner = i >= step ? before[i - step] : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner;
        const [a, c, d] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
        add = a <= c && a <= d ? left : c <= d ? up : corner;
      }
      row[i] = (row[i] + add) & 0xff;
    }
    for (let x = 0; x < width; x += 1) {
      if (type === 6) count.add(row[x * 4], row[x * 4 + 1], row[x * 4 + 2], row[x * 4 + 3]);
      else if (type === 2) count.add(row[x * 3], row[x * 3 + 1], row[x * 3 + 2], 255);
      else if (type === 4) count.add(row[x * 2], row[x * 2], row[x * 2], row[x * 2 + 1]);
      else {
        const value = (row[(x * depth) >> 3] >> (8 - depth - ((x * depth) & 7))) & ((1 << depth) - 1);
        if (type === 0) { const grey = (value * 255) / ((1 << depth) - 1); count.add(grey, grey, grey, 255); } else if (palette && value * 3 + 2 < palette.length) {
          count.add(palette[value * 3], palette[value * 3 + 1], palette[value * 3 + 2], clear && value < clear.length ? clear[value] : 255);
        }
      }
    }
    before = row;
  }
  return count.enough();
}

/** The same for a 32 bit picture inside an .ico. Other kinds count as seen. */
function bmpSeen(b, width, height) {
  if (b.length < 40 || u16(b, 14) !== 32) return true;
  const from = b.readUInt32LE(0);
  if (from + width * height * 4 > b.length) return true;
  const pixels = b.subarray(from, from + width * height * 4);
  let anyAlpha = false;
  for (let i = 3; i < pixels.length && !anyAlpha; i += 4) anyAlpha = pixels[i] !== 0;
  const count = counter();
  for (let i = 0; i < pixels.length; i += 4) count.add(pixels[i + 2], pixels[i + 1], pixels[i], anyAlpha ? pixels[i + 3] : 255);
  return count.enough();
}

function sizeOf(b) {
  if (isPng(b)) return pngSize(b);
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return jpegSize(b);
  const head = b.toString('latin1', 0, 12);
  if (/^GIF8[79]a/.test(head)) return gifSize(b);
  if (head.startsWith('RIFF') && head.endsWith('WEBP')) return webpSize(b);
  if (b.readUInt32LE(0) === 0x00010000) {
    const [big] = icoParts(b);
    if (!big) return null;
    const size = isPng(big.bytes) ? pngSize(big.bytes) : big;
    return size && { mime: 'image/x-icon', width: size.width, height: size.height };
  }
  return null;
}

function seen(b, mime) {
  if (mime === 'image/png') return pngSeen(b);
  if (mime !== 'image/x-icon') return true;
  const [big] = icoParts(b);
  return isPng(big.bytes) ? pngSeen(big.bytes) : bmpSeen(big.bytes, big.width, big.height);
}

function readImage(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 40 || bytes.length > MAX_BYTES) return null;
  try {
    const size = sizeOf(bytes);
    if (!size) return null;
    const { mime, width, height } = size;
    if (Math.min(width, height) < MIN_SIDE || Math.max(width, height) > MAX_SIDE || Math.max(width, height) / Math.min(width, height) > MAX_RATIO) return null;
    return seen(bytes, mime) ? { mime, width, height } : null;
  } catch {
    return null; // cut or broken: reading past the end throws
  }
}

module.exports = { readImage, MAX_BYTES };
