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
 * saving our own default template is byte-identical.
 *
 * Returns { html, changed }.
 */

const cheerio = require('cheerio');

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

function sanitizeEmailHtml(input) {
  const original = String(input ?? '');
  if (!original.trim()) return { html: original, changed: false };
  const isDocument = /<!doctype|<html[\s>]/i.test(original);
  const $ = cheerio.load(original, null, isDocument);
  let changed = false;

  const filterAttrs = (el) => {
    const tag = String(el.name || '').toLowerCase();
    for (const [rawName, value] of Object.entries(el.attribs || {})) {
      const name = rawName.toLowerCase();
      let keep = null;
      if (GLOBAL_ATTRS.has(name) || /^aria-[a-z-]+$/.test(name) || (TAG_ATTRS[tag] && TAG_ATTRS[tag].has(name))) {
        keep = value;
        if (URL_ATTRS.has(name)) keep = safeUrl(name, value);
        else if (name === 'style') keep = DANGEROUS_CSS.test(String(value)) ? null : value;
        else if (name === 'http-equiv') keep = /^\s*(content-type|x-ua-compatible)\s*$/i.test(String(value)) ? value : null;
        else if (name === 'target') keep = /^_(blank|self|parent|top)$/i.test(String(value)) ? value : null;
      }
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
  if (!changed) return { html: original, changed: false };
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
