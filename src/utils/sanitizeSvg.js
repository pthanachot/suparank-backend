/**
 * SVG sanitizer for images at rest (QA Nov 2026, round 4).
 *
 * An SVG is a document, not a bitmap: opened directly it can run <script>,
 * event handlers, javascript: links and <foreignObject> HTML. Uploads and
 * generated images were stored exactly as received. Inside the editor an SVG
 * is only ever an <img>, where none of that runs, but the file is also
 * reachable by URL and is exported to customers who may host it themselves.
 *
 * This is an allow-list: only known drawing elements survive (anything else is
 * removed with its content), and on what survives
 *   - every on* attribute is removed,
 *   - href / xlink:href may only be a same-document "#id" (plus an inline
 *     raster data: URI on <image>), so nothing external is loaded or linked,
 *   - any attribute carrying a script scheme or an external url() is removed,
 *   - <style> keeps plain rules only (no @import, no external url()),
 *   - animations may not target href or an event attribute,
 *   - DOCTYPE (and with it internal entity definitions), processing
 *     instructions and comments are dropped.
 * The output is re-serialized from the cleaned tree, never the input string.
 */

const cheerio = require('cheerio');

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
// Bounds (security review): the work is linear in the input, so capping the
// input caps the time. Depth and node caps stop a nesting bomb from blowing
// the stack or producing a file that hangs the renderer.
const MAX_SVG_BYTES = 2 * 1024 * 1024;
const MAX_DEPTH = 64;
const MAX_NODES = 50000;

const ALLOWED = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'title', 'desc', 'path', 'rect', 'circle', 'ellipse', 'line',
  'polyline', 'polygon', 'text', 'tspan', 'textpath', 'image', 'a', 'clippath', 'mask', 'pattern',
  'marker', 'lineargradient', 'radialgradient', 'stop', 'filter', 'style', 'switch', 'view',
  'animate', 'animatetransform', 'animatemotion', 'set', 'mpath',
]);
const ANIMATION = new Set(['animate', 'animatetransform', 'animatemotion', 'set']);
const DROPPED_ATTRS = new Set(['src', 'data', 'srcdoc', 'formaction', 'ping', 'xml:base', 'base', 'action', 'background', 'poster']);
const RASTER_DATA_URI = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;
const SCRIPT_SCHEME = /(?:javascript|vbscript|livescript|mocha):|data:(?!image\/(?:png|jpe?g|gif|webp)[;,])/i;
const DANGEROUS_CSS = /expression\s*\(|behavior\s*:|-moz-binding|javascript:|vbscript:|@import|@namespace|image-set\s*\(|image\s*\(|\\/i;
// Element names carry no prefix: a prefix can be bound to another namespace
// (XHTML), which would turn an allowed local name into a different element.
const ELEMENT_NAME = /^[A-Za-z][A-Za-z0-9_.-]*$/;
// Attribute names: plain, or the two prefixes whose namespace is fixed here.
const ATTR_NAME = /^(?:(?:xlink|xml):)?[A-Za-z_][A-Za-z0-9_.-]*$/;

const localName = (name) => String(name || '').toLowerCase().replace(/^[a-z0-9_-]+:/, '');
const isAllowed = (name) => {
  if (!ELEMENT_NAME.test(String(name || ''))) return false;
  const n = String(name).toLowerCase();
  return ALLOWED.has(n) || /^fe[a-z]+$/.test(n);
};

/** Browsers ignore whitespace and control characters inside a scheme. */
const compact = (v) => String(v || '').replace(/[\u0000- \u007f-\u009f\u200b-\u200f\u2028\u2029\u2060\ufeff]/g, '');

/**
 * Walk every url( token once, left to right (linear: the regex forms this
 * replaced rescanned to the end of the input from every "url(" when there was
 * no ")", which let a few hundred kilobytes of "url(" stall the process).
 * Returns { local, out }: `local` is true when every token is closed and
 * points inside this document; `out` is the value with every other closed
 * token replaced by `none`. An unclosed url( still loads in a browser (CSS
 * closes it at end of input), so it makes the value not local and is cut.
 */
function scanUrls(value) {
  const str = String(value || '');
  const open = /url\s*\(/gi;
  let local = true;
  let out = '';
  let pos = 0;
  let m;
  while ((m = open.exec(str)) !== null) {
    const close = str.indexOf(')', open.lastIndex);
    if (close === -1) {
      local = false;
      out += str.slice(pos, m.index);
      pos = str.length;
      break;
    }
    const target = str.slice(open.lastIndex, close).replace(/['"]/g, '').trim();
    if (target.startsWith('#')) {
      out += str.slice(pos, close + 1);
    } else {
      local = false;
      out += `${str.slice(pos, m.index)}none`;
    }
    pos = close + 1;
    open.lastIndex = pos;
  }
  return { local, out: out + str.slice(pos) };
}

/** Every url(...) in the value is closed and points inside this document. */
const urlsAreLocal = (value) => scanUrls(value).local;

function keepAttr(tag, nameRaw, value) {
  if (!ATTR_NAME.test(String(nameRaw))) return false; // also drops xmlns and xmlns:* (re-added by the serializer)
  const name = String(nameRaw).toLowerCase();
  const local = localName(name);
  if (/^on/.test(local) || /^xmlns/.test(name)) return false;
  if (DROPPED_ATTRS.has(name) || DROPPED_ATTRS.has(local)) return false;
  const v = compact(value);
  if (local === 'href') {
    if (v.startsWith('#')) return true;
    return (tag === 'image' || tag === 'feimage') && RASTER_DATA_URI.test(String(value).trim());
  }
  if (SCRIPT_SCHEME.test(v)) return false;
  if (!urlsAreLocal(value)) return false;
  if (local === 'style' && DANGEROUS_CSS.test(value)) return false;
  // A CSS escape can spell url( or a scheme; no drawing attribute needs one.
  if (/\\/.test(value) && !/^(?:id|class|aria-[a-z]+|data-[a-z0-9_.-]+)$/.test(name)) return false;
  // An animation may not rewrite a link target or install a handler.
  if (ANIMATION.has(tag) && local === 'attributename' && /^(?:[a-z]+:)?href$|^on/i.test(v)) return false;
  return true;
}

const escText = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function textOf(node) {
  if (node.type === 'text') return node.data || '';
  if (node.type === 'cdata' || node.type === 'tag' || node.type === 'style' || node.type === 'script') {
    return (node.children || []).map(textOf).join('');
  }
  return '';
}

/** Plain CSS rules only. Returns '' when the sheet must be dropped. */
function cleanCss(css) {
  if (DANGEROUS_CSS.test(css) || /<\/?[a-z!]/i.test(css)) return '';
  return scanUrls(css).out;
}

class SvgRejected extends Error {}

function serialize(node, isRoot, ctx, depth) {
  if (node.type === 'text') return escText(node.data || '');
  if (node.type === 'cdata') return escText(textOf(node));
  if (node.type !== 'tag' && node.type !== 'style' && node.type !== 'script') return ''; // comment, directive, PI
  if (node.type === 'script' || !isAllowed(node.name)) return '';
  if (depth > MAX_DEPTH || ++ctx.nodes > MAX_NODES) throw new SvgRejected('too deep or too large');
  const tag = localName(node.name);

  const attrs = [];
  let dropAnimation = false;
  for (const [name, value] of Object.entries(node.attribs || {})) {
    if (keepAttr(tag, name, value)) {
      attrs.push([name, value]);
      if (/^xlink:/i.test(name)) ctx.xlink = true;
    } else if (ANIMATION.has(tag) && localName(name) === 'attributename') dropAnimation = true;
  }
  if (dropAnimation) return '';

  let inner = '';
  let css = null;
  if (tag === 'style') {
    css = cleanCss(textOf(node));
    if (!css.trim()) return '';
    inner = escText(css);
  } else {
    inner = (node.children || []).map((c) => serialize(c, false, ctx, depth + 1)).join('');
  }
  // Namespaces are written here, never copied from the input: the root is
  // always the SVG namespace, and xlink is declared only when it is used.
  if (isRoot) {
    if (ctx.xlink) attrs.unshift(['xmlns:xlink', XLINK_NS]);
    attrs.unshift(['xmlns', SVG_NS]);
  }
  const attrStr = attrs.map(([n, v]) => ` ${n}="${escAttr(v)}"`).join('');
  return inner ? `<${node.name}${attrStr}>${inner}</${node.name}>` : `<${node.name}${attrStr}/>`;
}

function sanitizeOnce(input) {
  const $ = cheerio.load(input, { xml: { xmlMode: true, decodeEntities: true } }, false);
  const root = ($.root()[0].children || []).find((n) => n.type === 'tag');
  // Exact, unprefixed, lower-case root: XML is case-sensitive, so anything
  // else is not an SVG to a browser either.
  if (!root || root.name !== 'svg') return null;
  return serialize(root, true, { nodes: 0, xlink: false }, 0);
}

/**
 * Sanitize SVG markup. Returns the cleaned markup, or null when the input is
 * not a usable SVG (no <svg> root, too large, too deeply nested, binary or
 * UTF-16 bytes, gzip), so it must not be stored or served as one.
 *
 * The result is a fixed point: it is parsed and cleaned again and must come
 * out byte-identical. That closes parser differentials, because what a
 * browser receives is always this serializer's own canonical, well-formed
 * output and never a repaired form of the input.
 */
function sanitizeSvg(input) {
  if (typeof input !== 'string' || !input.trim()) return null;
  if (input.length > MAX_SVG_BYTES) return null;
  // NUL and other C0 controls are not legal XML (and are what UTF-16 or gzip
  // bytes look like when read as UTF-8). U+FFFD marks bytes that were not UTF-8.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd\ufffe\uffff]/.test(input)) return null;
  try {
    const first = sanitizeOnce(input.replace(/^\ufeff/, ''));
    if (first === null) return null;
    const second = sanitizeOnce(first);
    return second === first ? first : null;
  } catch {
    return null; // SvgRejected, or a stack overflow on a nesting bomb
  }
}

/** Buffer in, buffer out. Returns null when the bytes are not an SVG. */
function sanitizeSvgBuffer(buffer) {
  if (Buffer.isBuffer(buffer) && buffer.length > MAX_SVG_BYTES) return null;
  const out = sanitizeSvg(Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer || ''));
  return out === null ? null : Buffer.from(out, 'utf8');
}

/** True for any declared type a browser could treat as an SVG/XML document. */
function isSvgContentType(contentType) {
  return /svg|xml/i.test(String(contentType || ''));
}

/**
 * True when bytes are markup rather than a bitmap, whatever type was declared:
 * the first non-blank byte (after a BOM) of every raster format is not "<".
 * UTF-16 markup ("<\0" or "\0<") counts too, so it is refused, not stored.
 */
function looksLikeMarkup(buffer) {
  if (!Buffer.isBuffer(buffer)) return false;
  let i = 0;
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) i = 3;
  else if ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff)) i = 2;
  const limit = Math.min(buffer.length, i + 1024);
  while (i < limit && (buffer[i] === 0x20 || buffer[i] === 0x09 || buffer[i] === 0x0a || buffer[i] === 0x0d || buffer[i] === 0x00)) i++;
  return buffer[i] === 0x3c;
}

module.exports = { sanitizeSvg, sanitizeSvgBuffer, isSvgContentType, looksLikeMarkup, MAX_SVG_BYTES };
