/**
 * Newsletter rendering: Markdown subset -> email-safe HTML, personalization,
 * the email shell, and the pre-send content checks. Pure: no DB, no mail.
 *
 * SECURITY MODEL. The Markdown source is admin-written, but personalization
 * puts subscriber-supplied values (a name typed into the public signup form)
 * into it, so the renderer treats every byte as hostile:
 *   - the parser works on the RAW source and HTML-escapes every text run it
 *     emits, so no input byte ever reaches the output unescaped;
 *   - link, image and button URLs are checked on the raw value and only
 *     http(s) and mailto survive (images: http(s) only). Anything else is
 *     rendered as its plain label. The URL is escaped again for the attribute,
 *     so a quote can never close the attribute;
 *   - personalize() in `markdown` mode backslash-escapes Markdown syntax in
 *     the substituted values, so a name like "[Reset password](https://x)"
 *     renders as text, not as a link in an email from our domain.
 *
 * Every element carries inline styles (Gmail and Outlook drop or ignore most
 * <style> rules). Colours are the email design tokens (tests/emailDesignTokens).
 */
const { appUrl } = require('../../config/appUrl');
const { htmlEscape, headerSafe } = require('../../utils/htmlEscape');
const { htmlToText } = require('../../utils/htmlToText');
const { FONT_STACK, TRACKING_BODY, EMAIL_WIDTH } = require('../../utils/emailTheme');

const DEFAULT_ACCENT = '#2B5BE8';
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const SUBJECT_MAX = 90;
// Width of the card's content column (the card is EMAIL_WIDTH with 32px
// padding each side). Block images carry it as an attribute for Outlook,
// whose Word engine ignores max-width and shows an image at its natural size.
const BODY_IMG_WIDTH = EMAIL_WIDTH - 64;

// The editor's placeholder for an image upload that has not finished:
// `![Uploading name...]()`. Same pattern as the admin editor's
// UPLOAD_PLACEHOLDER_RE (components/newsletter/imageUtils.js).
const PENDING_UPLOAD_RE = /!\[Uploading [^\]\n]*\.\.\.\]\(\)/;
const PENDING_UPLOAD_RE_G = new RegExp(PENDING_UPLOAD_RE.source, 'g');

/** True when `md` still holds an upload placeholder (sending it would show "Uploading name..." to readers). */
function hasPendingUpload(md) {
  return typeof md === 'string' && PENDING_UPLOAD_RE.test(md);
}

// Characters a backslash can escape (CommonMark's ASCII punctuation subset we use).
const ESCAPABLE = '\\`*_{}[]()#+-.!>|:~<"\'';

// Caps that keep pathological input linear-ish (content is capped at 200k chars).
const MAX_LINK_TEXT = 1000;
const MAX_URL = 2048;
const MAX_QUOTE_DEPTH = 3;

// ─── Styles ──────────────────────────────────────────────────

const F = `font-family:${FONT_STACK};`;
const S = {
  p: `${F}margin:0 0 16px 0;font-size:16px;line-height:1.6;color:#374151;`,
  h1: `${F}margin:24px 0 12px 0;font-size:26px;line-height:1.3;font-weight:700;letter-spacing:-0.02em;color:#111827;`,
  h2: `${F}margin:24px 0 12px 0;font-size:21px;line-height:1.35;font-weight:700;letter-spacing:-0.015em;color:#111827;`,
  h3: `${F}margin:20px 0 8px 0;font-size:18px;line-height:1.4;font-weight:600;color:#111827;`,
  list: `${F}margin:0 0 16px 0;padding:0 0 0 24px;font-size:16px;line-height:1.6;color:#374151;`,
  li: `${F}margin:0 0 6px 0;font-size:16px;line-height:1.6;color:#374151;`,
  quote: `margin:0 0 16px 0;padding:4px 0 4px 16px;border-left:3px solid #E5E7EB;color:#4B5563;`,
  hr: 'border:0;border-top:1px solid #E5E7EB;height:0;margin:24px 0;',
  img: `display:block;width:100%;max-width:${BODY_IMG_WIDTH}px;height:auto;border:0;outline:none;text-decoration:none;margin:0 0 16px 0;`,
  inlineImg: 'max-width:100%;height:auto;border:0;outline:none;text-decoration:none;vertical-align:middle;',
  code: 'font-family:Menlo,Consolas,\'Courier New\',monospace;font-size:14px;background-color:#F3F4F6;color:#111827;padding:2px 4px;border-radius:4px;',
  link: (accent) => `color:${accent};text-decoration:underline;`,
};

function accentOf(opts) {
  const a = opts && opts.accentColor;
  return typeof a === 'string' && HEX_RE.test(a) ? a.toUpperCase() : DEFAULT_ACCENT;
}

// ─── URL policy ──────────────────────────────────────────────

/**
 * 'https' | 'http' | 'mailto' | null. Rejects whitespace and control chars
 * (they cannot appear in a URL we would want in an href) and anything with
 * another scheme (javascript:, data:, vbscript:, relative paths...).
 */
function urlKind(raw) {
  const url = String(raw || '');
  if (!url || url.length > MAX_URL) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001F\u007F]/.test(url)) return null;
  if (/^https:\/\/[^/?#\s]/i.test(url)) return 'https';
  if (/^http:\/\/[^/?#\s]/i.test(url)) return 'http';
  if (/^mailto:[^\s]+@[^\s]+/i.test(url)) return 'mailto';
  return null;
}

function isHttpUrl(raw) {
  const k = urlKind(raw);
  return k === 'https' || k === 'http';
}

// ─── Inline parser ───────────────────────────────────────────

/**
 * Parse `[text](url)` starting at s[i] === '['. Returns { text, url, end } or
 * null. Brackets in the text may nest (`[![alt](img)](href)`); the URL may
 * contain balanced parentheses (Wikipedia links). An optional title after the
 * URL (`[t](url "title")`) is accepted and ignored. `<url>` is unwrapped.
 */
function parseLinkAt(s, i) {
  if (s[i] !== '[') return null;
  let depth = 1;
  let j = i + 1;
  const textLimit = Math.min(s.length, i + 1 + MAX_LINK_TEXT);
  for (; j < textLimit; j++) {
    const c = s[j];
    if (c === '\\') {
      j++;
      continue;
    }
    if (c === '[') depth++;
    else if (c === ']') {
      depth--;
      if (depth === 0) break;
    }
  }
  if (depth !== 0 || s[j] !== ']' || s[j + 1] !== '(') return null;
  const text = s.slice(i + 1, j);
  let k = j + 2;
  let pd = 1;
  const urlLimit = Math.min(s.length, k + MAX_URL + 200);
  for (; k < urlLimit; k++) {
    const c = s[k];
    if (c === '\\') {
      k++;
      continue;
    }
    if (c === '(') pd++;
    else if (c === ')') {
      pd--;
      if (pd === 0) break;
    }
  }
  if (pd !== 0 || s[k] !== ')') return null;
  let inner = s.slice(j + 2, k).trim();
  let url;
  if (inner.startsWith('<')) {
    const close = inner.indexOf('>');
    url = close > 0 ? inner.slice(1, close) : inner;
  } else {
    // First whitespace-separated part is the URL; the rest is a title (ignored).
    url = inner.split(/\s+/)[0] || '';
  }
  // Backslash escapes count in a destination too (CommonMark), so a
  // personalized, Markdown-escaped value like {{email}} stays a working URL.
  url = url.replace(/\\([\\`*_{}[\]()#+\-.!>|:~<"'])/g, '$1');
  return { text, url, end: k + 1 };
}

const AUTOLINK_RE = /https?:\/\/[^\s<>"'`]+/iy;

/** Trim trailing punctuation off a bare URL; keep a ")" only when balanced. */
function trimAutolink(url) {
  let u = url;
  for (;;) {
    const last = u[u.length - 1];
    if (/[.,;:!?'"*_~]/.test(last)) {
      u = u.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const open = (u.match(/\(/g) || []).length;
      const close = (u.match(/\)/g) || []).length;
      if (close > open) {
        u = u.slice(0, -1);
        continue;
      }
    }
    return u;
  }
}

/**
 * Inline Markdown -> HTML. `ctx` = { accent, links: bool, stats }.
 * `memo` caches "no closer after position p" per delimiter so unclosed
 * delimiters cost O(n) in total instead of O(n) each.
 */
function inline(s, ctx) {
  const memo = {};
  let out = '';
  let buf = '';
  const flush = () => {
    if (buf) out += htmlEscape(buf);
    buf = '';
  };
  const noCloser = (key, from) => memo[key] !== undefined && from >= memo[key];

  let i = 0;
  while (i < s.length) {
    const c = s[i];

    // Backslash escape: the next punctuation char is literal.
    if (c === '\\' && i + 1 < s.length && ESCAPABLE.includes(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
      continue;
    }

    // `code` (no Markdown inside).
    if (c === '`' && !noCloser('`', i)) {
      const j = s.indexOf('`', i + 1);
      if (j === -1) memo['`'] = i;
      else if (j > i + 1) {
        flush();
        out += `<code style="${S.code}">${htmlEscape(s.slice(i + 1, j))}</code>`;
        i = j + 1;
        continue;
      }
    }

    // ![alt](url)
    if (c === '!' && s[i + 1] === '[') {
      const m = parseLinkAt(s, i + 1);
      if (m) {
        flush();
        out += renderImage(m.text, m.url, ctx, false);
        i = m.end;
        continue;
      }
    }

    // [text](url), including an inline [button: Label](url) (rendered as a link).
    if (c === '[' && ctx.links) {
      const m = parseLinkAt(s, i);
      if (m) {
        flush();
        const label = m.text.replace(/^button:\s*/i, '');
        out += renderLink(label, m.url, ctx);
        i = m.end;
        continue;
      }
    }

    // **strong** / __strong__ / *em* / _em_
    if (c === '*' || c === '_') {
      const m = parseEmphasisAt(s, i, ctx, memo);
      if (m) {
        flush();
        out += m.html;
        i = m.end;
        continue;
      }
    }

    // Bare http(s) URL -> link (so it is tracked and clickable everywhere).
    if (ctx.links && (c === 'h' || c === 'H') && (i === 0 || !/[A-Za-z0-9]/.test(s[i - 1]))) {
      AUTOLINK_RE.lastIndex = i;
      const m = AUTOLINK_RE.exec(s);
      if (m) {
        const url = trimAutolink(m[0]);
        if (url.length > 'https://'.length && isHttpUrl(url)) {
          flush();
          out += renderLink(url, url, ctx, { textIsLiteral: true });
          i += url.length;
          continue;
        }
      }
    }

    buf += c;
    i++;
  }
  flush();
  return out;
}

function parseEmphasisAt(s, i, ctx, memo) {
  const d = s[i];
  const isAlnum = (ch) => ch !== undefined && /[A-Za-z0-9]/.test(ch);
  // Intraword underscores (snake_case) never open emphasis.
  if (d === '_' && isAlnum(s[i - 1])) return null;

  // Strong: ** or __
  if (s[i + 1] === d) {
    const key = d + d;
    const start = i + 2;
    if (s[start] === undefined || /\s/.test(s[start])) return null;
    if (memo[key] !== undefined && start >= memo[key]) return null;
    let j = start;
    for (;;) {
      j = s.indexOf(key, j + 1);
      if (j === -1) {
        memo[key] = start;
        return null;
      }
      if (s[j - 1] === '\\' || /\s/.test(s[j - 1])) continue;
      if (d === '_' && isAlnum(s[j + 2])) continue;
      break;
    }
    return { html: `<strong>${inline(s.slice(start, j), ctx)}</strong>`, end: j + 2 };
  }

  // Em: * or _
  const start = i + 1;
  if (s[start] === undefined || /\s/.test(s[start])) return null;
  if (memo[d] !== undefined && start >= memo[d]) return null;
  let j = start;
  for (;;) {
    j = s.indexOf(d, j + 1);
    if (j === -1) {
      memo[d] = start;
      return null;
    }
    // Skip escaped closers, closers after a space, and the halves of a ** pair
    // (so `*a **b** c*` closes on the last star, not inside the strong run).
    if (s[j - 1] === '\\' || /\s/.test(s[j - 1]) || s[j + 1] === d || s[j - 1] === d) continue;
    if (d === '_' && isAlnum(s[j + 1])) continue;
    break;
  }
  return { html: `<em>${inline(s.slice(start, j), ctx)}</em>`, end: j + 1 };
}

function renderLink(text, url, ctx, { textIsLiteral = false } = {}) {
  const kind = urlKind(url);
  // Link text never contains another link (no nested <a>), images are fine.
  const label = textIsLiteral ? htmlEscape(text) : inline(text, { ...ctx, links: false });
  if (!kind) {
    ctx.stats.unsafe++;
    return label;
  }
  if (kind === 'http') ctx.stats.http++;
  const shown = label || htmlEscape(kind === 'mailto' ? url.replace(/^mailto:/i, '') : url);
  return `<a href="${htmlEscape(url)}" target="_blank" style="${S.link(ctx.accent)}">${shown}</a>`;
}

function renderImage(alt, url, ctx, block) {
  const kind = urlKind(url);
  // Alt is plain text: unescape backslash escapes, then HTML-escape.
  const altText = String(alt).replace(/\\(.)/g, '$1');
  if (kind !== 'https' && kind !== 'http') {
    ctx.stats.unsafe++;
    return altText ? htmlEscape(altText) : '';
  }
  if (kind === 'http') ctx.stats.http++;
  if (block) {
    return `<img src="${htmlEscape(url)}" alt="${htmlEscape(altText)}" width="${BODY_IMG_WIDTH}" style="${S.img}" />`;
  }
  return `<img src="${htmlEscape(url)}" alt="${htmlEscape(altText)}" style="${S.inlineImg}" />`;
}

/**
 * Outlook-safe button: a table cell with the bgcolor ATTRIBUTE (Outlook's Word
 * engine ignores background-color on an <a>). Same shape as
 * emailPortalController.ctaButton.
 */
function renderButton(label, url, ctx) {
  const kind = urlKind(url);
  const text = inline(label, { ...ctx, links: false }) || htmlEscape(url);
  if (!kind) {
    ctx.stats.unsafe++;
    return `<p style="${S.p}">${text}</p>`;
  }
  if (kind === 'http') ctx.stats.http++;
  return `<table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:24px auto;">
<tr>
<td align="center" bgcolor="${ctx.accent}" style="${F}border-radius:8px;background-color:${ctx.accent};">
<a href="${htmlEscape(url)}" target="_blank" style="display:inline-block;padding:13px 22px;${F}font-size:15px;line-height:20px;font-weight:600;letter-spacing:-0.01em;color:#FFFFFF;text-decoration:none;border-radius:8px;">${text}</a>
</td>
</tr>
</table>`;
}

// ─── Block parser ────────────────────────────────────────────

const RE = {
  hr: /^([-*_])(?:[ \t]*\1){2,}$/,
  heading: /^(#{1,3})[ \t]+(.+?)(?:[ \t]+#+)?$/,
  ul: /^[-*][ \t]+(.*)$/,
  ol: /^(\d{1,9})[.)][ \t]+(.*)$/,
  quote: /^>[ \t]?(.*)$/,
  button: /^\[button:/i,
};

/** A line that is exactly one `[...](...)` / `![...](...)` token. */
function wholeLineLink(t, offset) {
  const m = parseLinkAt(t, offset);
  return m && m.end === t.length ? m : null;
}

function renderBlocks(lines, ctx, depth) {
  const out = [];
  let para = [];
  const flushPara = () => {
    if (para.length) out.push(`<p style="${S.p}">${para.map((l) => inline(l, ctx)).join('<br>')}</p>`);
    para = [];
  };

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const t = raw.trim();
    if (!t) {
      flushPara();
      i++;
      continue;
    }

    if (RE.hr.test(t)) {
      flushPara();
      out.push(`<hr style="${S.hr}" />`);
      i++;
      continue;
    }

    const h = RE.heading.exec(t);
    if (h) {
      flushPara();
      const level = h[1].length;
      out.push(`<h${level} style="${S['h' + level]}">${inline(h[2], ctx)}</h${level}>`);
      i++;
      continue;
    }

    if (RE.button.test(t)) {
      const m = wholeLineLink(t, 0);
      if (m) {
        flushPara();
        out.push(renderButton(m.text.replace(/^button:\s*/i, ''), m.url, ctx));
        i++;
        continue;
      }
    }

    if (t.startsWith('![')) {
      const m = wholeLineLink(t, 1);
      if (m) {
        flushPara();
        const img = renderImage(m.text, m.url, ctx, true);
        // An unsafe image falls back to its alt text, which belongs in a paragraph.
        out.push(img.startsWith('<img') ? img : img ? `<p style="${S.p}">${img}</p>` : '');
        i++;
        continue;
      }
    }

    if (RE.quote.test(t)) {
      flushPara();
      const inner = [];
      while (i < lines.length && RE.quote.test(lines[i].trim())) {
        inner.push(RE.quote.exec(lines[i].trim())[1]);
        i++;
      }
      const body =
        depth < MAX_QUOTE_DEPTH
          ? renderBlocks(inner, ctx, depth + 1)
          : `<p style="${S.p}">${inner.map((l) => inline(l, ctx)).join('<br>')}</p>`;
      out.push(`<blockquote style="${S.quote}">${body}</blockquote>`);
      continue;
    }

    const ul = RE.ul.exec(t);
    let ol = ul ? null : RE.ol.exec(t);
    // Like CommonMark: only "1." starts an ordered list inside a paragraph, so
    // "2024. What a year" on a continuation line stays text.
    if (ol && para.length && ol[1] !== '1') ol = null;
    if (ul || ol) {
      flushPara();
      const ordered = Boolean(ol);
      const re = ordered ? RE.ol : RE.ul;
      const items = [];
      const start = ordered ? parseInt(ol[1], 10) : 1;
      while (i < lines.length) {
        const lt = lines[i].trim();
        const m = re.exec(lt);
        if (m) {
          items.push([ordered ? m[2] : m[1]]);
          i++;
          continue;
        }
        // Indented continuation line belongs to the previous item.
        if (lt && /^[ \t]{2,}/.test(lines[i]) && items.length) {
          items[items.length - 1].push(lt);
          i++;
          continue;
        }
        // Blank lines between items keep the list going (loose list).
        if (!lt) {
          let k = i;
          while (k < lines.length && !lines[k].trim()) k++;
          if (k < lines.length && re.exec(lines[k].trim())) {
            i = k;
            continue;
          }
        }
        break;
      }
      const tag = ordered ? 'ol' : 'ul';
      const startAttr = ordered && start !== 1 ? ` start="${start}"` : '';
      const lis = items
        .map((parts) => `<li style="${S.li}">${parts.map((p) => inline(p, ctx)).join('<br>')}</li>`)
        .join('');
      out.push(`<${tag}${startAttr} style="${S.list}">${lis}</${tag}>`);
      continue;
    }

    para.push(t);
    i++;
  }
  flushPara();
  return out.filter(Boolean).join('\n');
}

function renderWithStats(md, opts = {}) {
  const ctx = { accent: accentOf(opts), links: true, stats: { unsafe: 0, http: 0 } };
  const src = String(md ?? '').replace(/\r\n?/g, '\n');
  const html = src.trim() ? renderBlocks(src.split('\n'), ctx, 0) : '';
  return { html, stats: ctx.stats };
}

/** Markdown subset -> email-safe HTML fragment (inline styles only). */
function renderMarkdown(md, { accentColor } = {}) {
  return renderWithStats(md, { accentColor }).html;
}

// Small cache: a campaign renders the same (unpersonalized) body for every
// recipient, so the sender gets the Markdown pass once per campaign for free.
const MD_CACHE_MAX = 20;
const mdCache = new Map();
function renderMarkdownCached(md, accentColor) {
  const key = `${accentColor || ''}\u0000${md}`;
  if (mdCache.has(key)) return mdCache.get(key);
  const html = renderMarkdown(md, { accentColor });
  if (mdCache.size >= MD_CACHE_MAX) mdCache.delete(mdCache.keys().next().value);
  mdCache.set(key, html);
  return html;
}

// ─── Personalization ─────────────────────────────────────────

const TAG_RE = /\{\{\s*(name|first_name|email)\s*(?:\|([^{}]*?))?\s*\}\}/gi;
const MD_SPECIAL = /[\\`*_{}[\]()#+\-.!>|:~<"']/g;

/** Backslash-escape Markdown syntax so a value renders as literal text. */
function escapeMarkdown(v) {
  return String(v).replace(MD_SPECIAL, (c) => `\\${c}`);
}

/**
 * Replace {{name}}, {{name|fallback}}, {{first_name}}, {{first_name|fallback}}
 * and {{email}}. Unknown tags are left as they are.
 *   html: true      values (and fallbacks) are HTML-escaped
 *   markdown: true  subscriber values are Markdown-escaped (the fallback is
 *                   admin-written content and stays Markdown)
 * Substituted values never carry line breaks.
 */
function personalize(text, subscriber, { html = false, markdown = false } = {}) {
  const src = String(text ?? '');
  if (!src.includes('{{')) return src;
  const sub = subscriber || {};
  const name = String(sub.name || '').replace(/\s+/g, ' ').trim();
  const email = String(sub.email || '').replace(/\s+/g, '').trim();
  return src.replace(TAG_RE, (_m, tag, fallback) => {
    const key = tag.toLowerCase();
    let value = '';
    if (key === 'name') value = name;
    // First word, minus trailing punctuation ("Cara, the Great" -> "Cara").
    else if (key === 'first_name') value = (name.split(/\s+/)[0] || '').replace(/[,.;:!?]+$/, '');
    else value = email;
    const fb = fallback === undefined ? '' : fallback.replace(/[\r\n]+/g, ' ').trim();
    if (value) {
      if (html) return htmlEscape(value);
      if (markdown) return escapeMarkdown(value);
      return value;
    }
    return html ? htmlEscape(fb) : fb;
  });
}

function sampleSubscriber() {
  return { name: 'Alex Rivera', email: 'alex@example.com' };
}

// ─── Shell ───────────────────────────────────────────────────

/** Zero-width padding after the preheader (see emailPortalController PREHEADER_PAD). */
const PREHEADER_PAD = '&#847;&zwnj;&nbsp;'.repeat(60);

function logoUrl() {
  return `${appUrl()}/brand/suparank-mark.png`;
}

/**
 * The 600px Outlook-safe document every newsletter email uses: preheader,
 * header (SupaRank mark + newsletter name), white card with `bodyHtml`, a
 * muted footer under the card, and an optional open pixel last.
 * All arguments except bodyHtml/footerHtml/topHtml are plain text and escaped
 * here. `topHtml` (optional) is a small muted line above the card ("View in
 * browser").
 */
function renderShell({ title, preheader, newsletterName, bodyHtml, footerHtml, openPixelUrl, topHtml }) {
  const name = htmlEscape(newsletterName || 'SupaRank');
  const pixel = openPixelUrl
    ? `\n<img src="${htmlEscape(openPixelUrl)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;outline:none;" />`
    : '';
  const top = topHtml
    ? `<table role="presentation" width="${EMAIL_WIDTH}" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:${EMAIL_WIDTH}px;">
        <tr>
          <td align="right" style="padding:0 4px 8px 4px;${F}font-size:12px;line-height:1.5;color:#6B7280;">${topHtml}</td>
        </tr>
      </table>
      `
    : '';
  return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" lang="en">
<head>
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light" />
<meta name="supported-color-schemes" content="light" />
<title>${htmlEscape(title || newsletterName || '')}</title>
<!--[if mso]><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->
<style>
  body { margin:0 !important; padding:0 !important; width:100% !important; }
  table { border-collapse:collapse; }
  img { border:0; outline:none; text-decoration:none; -ms-interpolation-mode:bicubic; }
  body, table, td { -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%; }
  @media only screen and (max-width:${EMAIL_WIDTH}px) {
    .sr-card { width:100% !important; }
    .sr-pad { padding:24px 20px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background-color:#F7F8FA;">
<div class="sr-preheader" style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;color:#F7F8FA;">${htmlEscape(preheader || '')}${PREHEADER_PAD}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#F7F8FA;">
  <tr>
    <td align="center" style="padding:24px 12px;">
      <!--[if mso]><table role="presentation" width="${EMAIL_WIDTH}" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
      ${top}<table role="presentation" class="sr-card" width="${EMAIL_WIDTH}" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:${EMAIL_WIDTH}px;background-color:#FFFFFF;border:1px solid #E5E7EB;border-radius:12px;">
        <tr>
          <td class="sr-pad" style="padding:32px;${F}font-size:16px;letter-spacing:${TRACKING_BODY};color:#111827;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin:0 0 28px 0;">
  <tr>
    <td style="padding:0 10px 0 0;vertical-align:middle;"><img src="${htmlEscape(logoUrl())}" alt="SupaRank" height="32" style="display:block;height:32px;width:auto;border:0;outline:none;text-decoration:none;" /></td>
    <td style="${F}vertical-align:middle;"><span style="${F}font-size:17px;font-weight:700;letter-spacing:-0.02em;color:#111827;">${name}</span></td>
  </tr>
</table>
${bodyHtml}
          </td>
        </tr>
      </table>
      <table role="presentation" width="${EMAIL_WIDTH}" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:${EMAIL_WIDTH}px;">
        <tr>
          <td align="center" style="padding:20px 24px 8px 24px;${F}font-size:12px;line-height:1.6;color:#6B7280;">
${footerHtml || ''}
          </td>
        </tr>
      </table>
      <!--[if mso]></td></tr></table><![endif]-->
    </td>
  </tr>
</table>${pixel}
</body>
</html>`;
}

/** Postal address as escaped HTML (line breaks kept). */
function postalHtml(addr) {
  return String(addr || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map(htmlEscape)
    .join('<br>');
}

/** Rewrite every http(s) <a href> in a fragment WE rendered (user text is escaped, so no raw <a> can come from it). */
function rewriteAnchors(html, rewriteLink) {
  return html.replace(/<a href="([^"]*)"/g, (whole, escapedHref) => {
    const raw = escapedHref
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&');
    if (!isHttpUrl(raw)) return whole;
    let next;
    try {
      next = rewriteLink(raw);
    } catch {
      return whole;
    }
    if (typeof next !== 'string' || !next) return whole;
    return `<a href="${htmlEscape(next)}"`;
  });
}

/**
 * Render one newsletter email for one subscriber.
 * links    = { unsubscribeUrl, webVersionUrl? }  footer link and the optional
 *            "View in browser" line at the top (neither is click-tracked).
 *            Previews and test sends pass no webVersionUrl, so they never
 *            show it; the web version itself does not pass one either.
 * tracking = { openPixelUrl: string|null, rewriteLink: ((url) => string)|null }
 * Returns { subject, html, text }.
 */
function renderEmail({ subject, preheader, content, settings, subscriber, links, tracking } = {}) {
  const st = settings || {};
  const sub = subscriber || sampleSubscriber();
  const accent = st.accentColor;
  const newsletterName = st.name || 'SupaRank';

  const outSubject = headerSafe(personalize(subject, sub));
  const outPreheader = headerSafe(personalize(preheader, sub));

  const md = String(content ?? '');
  let body = md.includes('{{')
    ? renderMarkdown(personalize(md, sub, { markdown: true }), { accentColor: accent })
    : renderMarkdownCached(md, accent);
  if (tracking && typeof tracking.rewriteLink === 'function') body = rewriteAnchors(body, tracking.rewriteLink);

  const unsubscribeUrl = (links && links.unsubscribeUrl) || '#';
  const address = postalHtml(st.postalAddress);
  const footerHtml = [
    `<p style="${F}margin:0 0 8px 0;font-size:12px;line-height:1.6;color:#6B7280;">You are receiving this because you subscribed to ${htmlEscape(newsletterName)}.</p>`,
    `<p style="${F}margin:0 0 8px 0;font-size:12px;line-height:1.6;color:#6B7280;"><a href="${htmlEscape(unsubscribeUrl)}" target="_blank" style="color:#6B7280;text-decoration:underline;">Unsubscribe</a></p>`,
    address ? `<p style="${F}margin:0;font-size:12px;line-height:1.6;color:#9CA3AF;">${address}</p>` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const webVersionUrl = links && isHttpUrl(links.webVersionUrl) ? links.webVersionUrl : null;
  const topHtml = webVersionUrl
    ? `<a href="${htmlEscape(webVersionUrl)}" target="_blank" style="color:#6B7280;text-decoration:underline;">View in browser</a>`
    : '';

  const html = renderShell({
    title: outSubject,
    preheader: outPreheader,
    newsletterName,
    bodyHtml: body,
    footerHtml,
    openPixelUrl: tracking && tracking.openPixelUrl ? tracking.openPixelUrl : null,
    topHtml,
  });

  let text = htmlToText(html);
  // The text part opens with the web version link (htmlToText may render it
  // as "View in browser (url)" already; never twice).
  if (webVersionUrl && !text.includes(webVersionUrl)) text = `View in browser: ${webVersionUrl}\n\n${text}`;
  // htmlToText drops "#" and mailto hrefs; the text part must still carry the
  // unsubscribe URL (and the address) for plain-text readers.
  if (unsubscribeUrl !== '#' && !text.includes(unsubscribeUrl)) text += `\n\nUnsubscribe: ${unsubscribeUrl}`;
  const plainAddress = String(st.postalAddress || '').trim();
  if (plainAddress) {
    const firstLine = plainAddress.split(/\r?\n/)[0].trim();
    if (firstLine && !text.includes(firstLine)) text += `\n${plainAddress}`;
  }

  return { subject: outSubject, html, text };
}

/**
 * The body of an issue for a web page (public archive): the Markdown body
 * only, with no email shell, no footer and no tracking. `subscriber` defaults
 * to an anonymous reader ({}), so every tag falls back ({{name|there}} ->
 * "there", {{email}} -> ""). bodyHtml comes from the same renderer as the
 * email (every text run escaped, http(s)/mailto links only), so a page may
 * embed it as HTML.
 * Returns { subject, preheader, bodyHtml }.
 */
function renderWeb({ subject, preheader, content, settings, subscriber } = {}) {
  const st = settings || {};
  const sub = subscriber || {};
  const md = String(content ?? '');
  const bodyHtml = md.includes('{{')
    ? renderMarkdown(personalize(md, sub, { markdown: true }), { accentColor: st.accentColor })
    : renderMarkdownCached(md, st.accentColor);
  return {
    subject: headerSafe(personalize(subject, sub)),
    preheader: headerSafe(personalize(preheader, sub)),
    bodyHtml,
  };
}

/**
 * Warning codes shown before sending:
 * missing_subject, subject_too_long, empty_content, missing_postal_address,
 * unsafe_links (non-http(s)/mailto links dropped), http_links (plain http://),
 * pending_upload (an image upload placeholder is still in the content).
 */
function checkContent({ subject, content, settings } = {}) {
  const warnings = [];
  const subj = String(subject ?? '').trim();
  if (!subj) warnings.push('missing_subject');
  if (subj.length > SUBJECT_MAX) warnings.push('subject_too_long');
  const md = String(content ?? '');
  if (!md.trim()) warnings.push('empty_content');
  if (!String((settings && settings.postalAddress) || '').trim()) warnings.push('missing_postal_address');
  const pending = hasPendingUpload(md);
  if (pending) warnings.push('pending_upload');
  if (md.trim()) {
    // A placeholder has an empty URL: it is reported as pending_upload, not
    // also as an unsafe link.
    const checked = pending ? md.replace(PENDING_UPLOAD_RE_G, '') : md;
    const { stats } = renderWithStats(checked, { accentColor: settings && settings.accentColor });
    if (stats.unsafe > 0) warnings.push('unsafe_links');
    if (stats.http > 0) warnings.push('http_links');
  }
  return warnings;
}

module.exports = {
  renderMarkdown,
  personalize,
  renderEmail,
  renderWeb,
  sampleSubscriber,
  checkContent,
  hasPendingUpload,
  PENDING_UPLOAD_RE,
  BODY_IMG_WIDTH,
  // Shared with subscriberService (confirmation email) and tests.
  renderShell,
  postalHtml,
  escapeMarkdown,
  isHttpUrl,
  urlKind,
  SUBJECT_MAX,
};
