/**
 * Allowlist sanitizer for tenant email template HTML (D26, EML-3, EML-9).
 *
 * Agency templates are sent to their clients from our shared mail account,
 * so the saved HTML may only contain email layout markup:
 *   - document, table and text tags (see ALLOWED_TAGS); unknown tags are
 *     unwrapped (their content stays);
 *   - dropped with their content: script, iframe, object, embed, form and
 *     form controls, svg, math, base, link, frames, media, template;
 *   - attributes from an allowlist only (no on* handlers, no data-*);
 *     href: http, https, mailto, tel, relative, or a {{placeholder}};
 *     src/background: http, https, or a {{placeholder}};
 *   - style attributes and <style> blocks are dropped when they carry
 *     expression(), javascript:, behavior, -moz-binding, @import, a
 *     backslash escape, or url() to anything but https;
 *   - Outlook conditional comments (<!--[if mso]>…) are kept unless they
 *     contain active markup; plain comments are kept (never rendered).
 *
 * Parsing uses cheerio (parse5, the browser's HTML algorithm), never a regex.
 * When nothing is disallowed the ORIGINAL string is returned untouched, so
 * saving our own default template is byte-identical. "Nothing" is checked
 * twice: on the parsed tree, and on the raw tokens (htmlparser2, no tree
 * rules), because the tree builder silently drops some tokens (R4-4). When
 * either finds something, the sanitized tree is returned instead.
 *
 * Returns { html, changed }.
 */

const cheerio = require('cheerio');
// htmlparser2 is cheerio's own tokenizer (a cheerio dependency): resolve it
// the way cheerio does, so the version always matches the installed cheerio.
const htmlparser2 = require(
  require.resolve('htmlparser2', { paths: [require('node:path').dirname(require.resolve('cheerio'))] })
);

const ALLOWED_TAGS = new Set([
  'html', 'head', 'body', 'title', 'meta', 'style',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup', 'col',
  'div', 'span', 'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'a', 'img', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del', 'ins', 'small', 'big',
  'sup', 'sub', 'blockquote', 'q', 'cite', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'center', 'font', 'pre', 'code', 'abbr', 'address', 'article', 'section', 'header',
  'footer', 'main', 'figure', 'figcaption', 'mark', 'time', 'wbr',
]);

const DROP_WHOLE = new Set([
  'script', 'noscript', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'template',
  'base', 'link', 'svg', 'math', 'picture', 'source', 'video', 'audio', 'track', 'canvas',
  'form', 'input', 'textarea', 'select', 'option', 'optgroup', 'button', 'datalist', 'output',
  'xmp', 'plaintext', 'noembed', 'noframes', 'param', 'portal', 'dialog', 'slot',
]);

const GLOBAL_ATTRS = new Set([
  'style', 'class', 'id', 'align', 'valign', 'width', 'height', 'bgcolor', 'border',
  'cellpadding', 'cellspacing', 'role', 'alt', 'title', 'lang', 'dir', 'colspan', 'rowspan',
  'color', 'face', 'size', 'nowrap', 'scope', 'summary', 'span', 'start', 'type', 'hspace', 'vspace',
]);

const TAG_ATTRS = {
  a: new Set(['href', 'target', 'rel', 'name']),
  img: new Set(['src']),
  html: new Set(['xmlns', 'xmlns:v', 'xmlns:o', 'xmlns:w']),
  meta: new Set(['charset', 'name', 'content', 'http-equiv']),
  style: new Set(['media']),
  table: new Set(['background']),
  td: new Set(['background']),
  th: new Set(['background']),
  body: new Set(['background']),
};

const URL_ATTRS = new Set(['href', 'src', 'background']);
const HREF_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);
const IMAGE_SCHEMES = new Set(['http', 'https']);

const DANGEROUS_CSS =
  /expression\s*\(|javascript\s*:|vbscript\s*:|behavior\s*:|-moz-binding|@import|\\|url\s*\(\s*['"]?\s*(?!https:\/\/|\{\{\w+\}\})/i;

const DANGEROUS_IN_COMMENT =
  /<\s*\/?\s*(script|iframe|object|embed|applet|form|input|button|textarea|select|svg|math|base|link|meta|frame|frameset|portal)\b|javascript\s*:|vbscript\s*:|\son[a-z]+\s*=|expression\s*\(|@import/i;

const PLACEHOLDER_START = /^\{\{\w+\}\}/;

/** The URL rule for one attribute. Returns the value to keep, or null. */
function safeUrl(attr, value) {
  const raw = String(value ?? '').trim();
  if (!raw) return attr === 'href' ? value : null;
  // Browsers strip control characters and whitespace before reading a scheme.
  const compact = raw.toLowerCase().replace(/[\u0000- \u007f-\u009f]/g, '');
  if (PLACEHOLDER_START.test(compact)) return value;
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(compact);
  if (attr === 'href') {
    if (!scheme) return value; // relative or #anchor
    return HREF_SCHEMES.has(scheme[1]) ? value : null;
  }
  return scheme && IMAGE_SCHEMES.has(scheme[1]) ? value : null;
}

/** The allowlist rule for one attribute. Returns the value to keep, or null. */
function attrVerdict(tag, name, value) {
  if (!(GLOBAL_ATTRS.has(name) || /^aria-[a-z-]+$/.test(name) || (TAG_ATTRS[tag] && TAG_ATTRS[tag].has(name)))) {
    return null;
  }
  if (URL_ATTRS.has(name)) return safeUrl(name, value);
  if (name === 'style') return DANGEROUS_CSS.test(String(value)) ? null : value;
  if (name === 'http-equiv') return /^\s*(content-type|x-ua-compatible)\s*$/i.test(String(value)) ? value : null;
  if (name === 'target') return /^_(blank|self|parent|top)$/i.test(String(value)) ? value : null;
  return value;
}

/**
 * R4-4: a token-level audit of the RAW string, without the HTML tree rules.
 * The tree builder silently drops some tokens: <body onload>, <head>,
 * <frameset>/<frame> in a fragment, a <tr> after text, a repeated attribute.
 * visit() never sees those, so the original string must not be returned as
 * "clean" when the raw tokens hold anything the allowlist would remove.
 * True when the raw markup has a disallowed tag, attribute or conditional
 * comment, or a repeated attribute.
 */
function rawMarkupUnsafe(original) {
  let unsafe = false;
  let tag = '';
  let seen = new Set();
  const parser = new htmlparser2.Parser(
    {
      onopentagname(name) {
        tag = String(name).toLowerCase();
        seen = new Set();
        if (DROP_WHOLE.has(tag) || !ALLOWED_TAGS.has(tag)) unsafe = true;
      },
      onattribute(rawName, value) {
        const name = String(rawName).toLowerCase();
        if (seen.has(name)) unsafe = true;
        seen.add(name);
        if (attrVerdict(tag, name, value) === null) unsafe = true;
      },
      oncomment(data) {
        const text = String(data || '');
        if (/^\s*\[if/i.test(text) && DANGEROUS_IN_COMMENT.test(text)) unsafe = true;
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true }
  );
  parser.end(original);
  return unsafe;
}

function sanitizeEmailHtml(input) {
  const original = String(input ?? '');
  if (!original.trim()) return { html: original, changed: false };
  const isDocument = /<!doctype|<html[\s>]/i.test(original);
  const $ = cheerio.load(original, null, isDocument);
  let changed = false;

  const filterAttrs = (el) => {
    const tag = String(el.name || '').toLowerCase();
    for (const [rawName, value] of Object.entries(el.attribs || {})) {
      const keep = attrVerdict(tag, rawName.toLowerCase(), value);
      if (keep === null) {
        delete el.attribs[rawName];
        changed = true;
      }
    }
  };

  const visit = (node) => {
    for (const child of [...(node.children || [])]) {
      if (child.type === 'comment') {
        const data = String(child.data || '');
        if (/^\s*\[if/i.test(data) && DANGEROUS_IN_COMMENT.test(data)) {
          $(child).remove();
          changed = true;
        }
        continue;
      }
      if (child.type !== 'tag' && child.type !== 'script' && child.type !== 'style') continue;
      const tag = String(child.name || '').toLowerCase();
      if (DROP_WHOLE.has(tag)) {
        $(child).remove();
        changed = true;
        continue;
      }
      if (tag === 'style') {
        if (DANGEROUS_CSS.test($(child).text())) {
          $(child).remove();
          changed = true;
          continue;
        }
        filterAttrs(child);
        continue;
      }
      if (!ALLOWED_TAGS.has(tag)) {
        visit(child);
        $(child).replaceWith($(child).contents());
        changed = true;
        continue;
      }
      filterAttrs(child);
      if (tag === 'img' && !child.attribs.src) {
        $(child).remove();
        changed = true;
        continue;
      }
      visit(child);
    }
  };

  visit($.root()[0]);
  // The original string is returned only when the parsed tree needed no
  // change AND the raw tokens hold nothing the tree builder dropped (R4-4).
  // Otherwise the sanitized tree is serialized: only what was visited ships.
  if (!changed && !rawMarkupUnsafe(original)) return { html: original, changed: false };
  return { html: isDocument ? $.html() : $.root().html(), changed: true };
}

/** Every {{placeholder}} name used in a string, in order, unique. */
function placeholdersIn(text) {
  const out = [];
  const re = /\{\{(\w+)\}\}/g;
  let m;
  while ((m = re.exec(String(text ?? ''))) !== null) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

module.exports = { sanitizeEmailHtml, placeholdersIn, safeUrl };
