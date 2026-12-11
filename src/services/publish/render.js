'use strict';

/**
 * Publish: the CMS body of an article, built on the server from the SAVED
 * blocks (SPEC D11). Never from the browser.
 *
 * Two layers:
 * 1. renderBodyHtml(blocks, { siteOrigin }) is a CommonJS port of the editor's
 *    published HTML export (suparank/components/editor/utils.ts blocksToHtml,
 *    non-annotate mode), body only: nested lists by indent, heading ids, the
 *    FAQ heading rule, CTA heading + description + button, toggles from
 *    toggleData, captions, image width/alignment, tables through
 *    tableCellInline, embeds, code, the table of contents. The fixture
 *    tests/fixtures/publishRender/parity-cases.json pins it, so the frontend
 *    can add the same check against blocksToHtml.
 * 2. renderForCms(content, opts) runs the same renderer with the CMS profile:
 *    h1 blocks and the TOC block are left out (the CMS title is the H1 and
 *    themes build their own TOC), images become tokens src="sr-img:N" that
 *    images.js resolves, the hero image can become the featured image, embeds
 *    follow the provider's rule, and a final allowlist pass removes data-sr-*,
 *    on* handlers, unsafe URLs and every tag a post body must not carry. The
 *    result is one line with no blank lines, because WordPress wpautop turns
 *    a blank line into a new paragraph.
 *
 * Provider-specific transforms (Webflow RichText limits, Wix Ricos) live in
 * the adapters, not here.
 */

const cheerio = require('cheerio');
const { isFaqHeadingText } = require('../faqHeading');
const { cellInlineHtml } = require('../tableCellInline');

const TOKEN_PREFIX = 'sr-img:';
const FEATURED_TOKEN = 'sr-img:featured';
const MAX_IMAGES = 40;

const WARN = {
  h1: 'The H1 heading was left out. Your site shows the post title as the H1.',
  toc: 'The table of contents block was left out. Your site theme can add one.',
  youtubeLink: 'A YouTube video was sent as a link. This site does not accept video embeds.',
  embedLink: 'An embedded item was sent as a link.',
  embedUnsafe: 'An embed with an unsafe address was left out.',
  imageEmpty: 'An image block with no image was left out.',
  imageUnsafe: 'An image with an unsafe address was left out.',
  ctaNoLink: 'A call to action button has no link. The button was left out.',
};

/* ── Escaping and URL rules (twins of the editor's utils.ts) ─────────────── */

function escapeHtmlText(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeHtmlAttr(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Character references decoded for scheme detection only (utils.ts twin). */
function decodeCharRefsForScheme(v) {
  const named = { colon: ':', tab: '\t', newline: '\n', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  let out = v;
  for (let i = 0; i < 2; i++) {
    out = out.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));?/gi, (m, hex, dec, name) => {
      if (name) {
        const r = named[String(name).toLowerCase()];
        return r === undefined ? m : r;
      }
      const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
  }
  return out;
}

/** The editor's sanitizeHref: http(s), mailto, tel or a relative URL; '' when refused. */
function sanitizeHref(raw) {
  const url = String(raw || '').trim();
  if (!url) return '';
  const allowed = ['http', 'https', 'mailto', 'tel'];
  const schemeOf = (v) => v.toLowerCase().replace(/[\u0000- ]/g, '').match(/^([a-z][a-z0-9+.-]*):/);
  const schemeMatch = schemeOf(url);
  if (schemeMatch && !allowed.includes(schemeMatch[1])) return '';
  if (url.includes('&')) {
    const decoded = decodeCharRefsForScheme(url);
    const decodedScheme = decoded !== url ? schemeOf(decoded) : null;
    if (decodedScheme && !allowed.includes(decodedScheme[1])) return '';
  }
  return url;
}

const B2_IMAGE_PREFIX = '/api/b2-image/';

function isSvgSrc(src) {
  const s = String(src || '').trim();
  return /^data:image\/svg\+xml/i.test(s) || /\.svgz?(?:[?#]|$)/i.test(s);
}

/** An image src for a published file: http(s), a relative path or data:image. */
function exportImageSrc(raw, siteOrigin) {
  const src = String(raw || '').trim();
  if (!src) return '';
  if (/^data:image\//i.test(src)) return src;
  const safe = sanitizeHref(src);
  if (!safe || /^(mailto|tel):/i.test(safe)) return '';
  if (siteOrigin && safe.startsWith(B2_IMAGE_PREFIX)) return siteOrigin.replace(/\/+$/, '') + safe;
  return safe;
}

/** A CTA href: an unsafe scheme, an empty value and the bare "https://" prefill become "#". */
function exportCtaHref(raw) {
  const safe = sanitizeHref(raw || '');
  if (!safe || /^https?:\/*$/i.test(safe)) return '#';
  return safe;
}

const DEFAULT_CTA_DESCRIPTION = 'Take the next step and see the difference.';

/** The writer's CTA sentence, or the default the editor shows. '' = removed. */
function ctaDescription(cta) {
  if (!cta) return '';
  return typeof cta.description === 'string' ? cta.description.trim() : DEFAULT_CTA_DESCRIPTION;
}

/* ── Slugs and heading ids ───────────────────────────────────────────────── */

const SLUG_LATIN_EXTRA = { 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ø': 'o', 'đ': 'd', 'ð': 'd', 'ł': 'l', 'þ': 'th' };

/** The editor's slugify (utils.ts): keeps letters of every script. Not the
 *  backend's ASCII export slug, which would turn a Thai heading into "section". */
function slugify(input, final = false) {
  let s = String(input || '')
    .replace(/\p{Script=Latin}\p{M}*/gu, (m) => m.normalize('NFKD').replace(/\p{M}+/gu, ''))
    .normalize('NFC').toLowerCase()
    .replace(/[ßæœøđðłþ]/g, (c) => SLUG_LATIN_EXTRA[c])
    .replace(/['’]/g, '')
    .replace(/[︀-️⃣]|\uDB40[\uDD00-\uDDEF]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}-]+/gu, '-')
    .replace(/(^|-)\p{M}+/gu, '$1')
    .replace(/-+/g, '-');
  if (final) s = s.replace(/^-+|-+$/g, '');
  return s;
}

/** The entity-decoded text of an HTML fragment, as the DOM's textContent. */
function htmlToPlainText(html) {
  if (!html) return '';
  return cheerio.load(String(html), null, false).root().text();
}

function headingPlainText(html) {
  return htmlToPlainText(html || '').replace(/\s+/g, ' ').trim();
}

/** A unique id for every h2-h6 block, by block index (utils.ts exportHeadingIds). */
function exportHeadingIds(blocks) {
  const used = new Set();
  return blocks.map((b) => {
    if (!/^h[2-6]$/.test(b.type)) return undefined;
    const base = slugify(headingPlainText(b.text), true) || 'section';
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    return id;
  });
}

function stripHtml(html) {
  return html ? String(html).replace(/<[^>]*>/g, '') : '';
}

const BASIC_ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"' };
function decodeBasicEntities(s) {
  return s.replace(/&(nbsp|amp|lt|gt|quot);/gi, (_m, name) => BASIC_ENTITIES[name.toLowerCase()]);
}

/** An FAQ block gets an "FAQ" heading unless the block before it already is one. */
function exportsFaqHeading(blocks, index) {
  const prev = blocks[index - 1];
  return !(prev && /^h[2-6]$/.test(prev.type) && isFaqHeadingText(decodeBasicEntities(stripHtml(prev.text || ''))));
}

function tocHeadings(blocks) {
  const out = [];
  blocks.forEach((b, i) => {
    if (b.type !== 'h2' && b.type !== 'h3') return;
    const text = headingPlainText(b.text);
    if (text) out.push({ index: i, level: b.type === 'h2' ? 2 : 3, text });
  });
  return out;
}

function exportTocEntries(blocks, ids) {
  const out = [];
  for (const h of tocHeadings(blocks)) {
    const id = ids[h.index];
    if (id) out.push({ level: h.level, text: h.text, id });
  }
  return out;
}

/* ── Hero image (twin of exportService.heroImageIndex and the editor's
      exportImageLoading.ts; tests/fixtures/exportStructure pins all three) ── */

const HERO_MAX_WORDS = 100;
const INTRO_TYPES = new Set(['h1', 'p', 'quote', 'li', 'ol']);
const wordsIn = (html) => String(html || '').replace(/<[^>]*>/g, ' ').split(/\s+/).filter(Boolean).length;

function heroImageIndex(blocks) {
  let words = 0;
  for (let i = 0; i < (blocks || []).length; i++) {
    const b = blocks[i];
    if (!b) continue;
    if (b.type === 'img') {
      if (String(b.src || '').trim()) return i;
      continue;
    }
    if (!INTRO_TYPES.has(b.type)) return -1;
    if (b.type !== 'h1') {
      words += wordsIn(b.text);
      if (words > HERO_MAX_WORDS) return -1;
    }
  }
  return -1;
}

function imageLoadingAttrs(isHero) {
  return isHero ? ' fetchpriority="high" decoding="async"' : ' loading="lazy" decoding="async"';
}

/* ── Table cells stored before B57 (utils.ts cleanStoredTableCell) ───────── */

const CELL_INLINE_TAG = 'strong|b|em|i|u|s|del|strike|code|a|span|sub|sup|mark|font';
const CELL_PAIRED_TAG = new RegExp(`<(${CELL_INLINE_TAG})(\\s[^<>]*)?>[\\s\\S]*?</\\1\\s*>`, 'i');
const CELL_ANY_TAG = new RegExp(`</?(?:${CELL_INLINE_TAG}|br)(?:\\s[^<>]*)?/?>`, 'gi');

/** The editor cleans these on load, so its export never sees the markup. */
function cleanStoredTableCell(cell) {
  if (typeof cell !== 'string' || !cell.includes('<') || !CELL_PAIRED_TAG.test(cell)) return cell;
  const text = cell.replace(/<br\s*\/?>/gi, ' ').replace(CELL_ANY_TAG, '')
    .replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#0*39;/g, "'").replace(/&amp;/gi, '&');
  return text.replace(/[\s ]+/g, ' ').trim();
}

/* ── HTML serialization (as the DOM's innerHTML writes it) ───────────────── */

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const RAW_TEXT_TAGS = new Set(['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext', 'noscript']);
const BARE_BOOLEAN_ATTRS = new Set(['disabled', 'checked', 'allowfullscreen']);

function escText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/ /g, '&nbsp;');
}

function escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/ /g, '&nbsp;');
}

function attrString(attrs, bareBooleans) {
  return attrs.map(([n, v]) => (bareBooleans && v === '' && BARE_BOOLEAN_ATTRS.has(n) ? ` ${n}` : ` ${n}="${escAttr(v)}"`)).join('');
}

/** Serialize parsed nodes. `bareBooleans` writes `disabled` instead of `disabled=""`. */
function serializeNodes(nodes, { bareBooleans = false, rawParent = false } = {}) {
  let html = '';
  for (const node of nodes || []) {
    if (node.type === 'text') {
      html += rawParent ? node.data || '' : escText(node.data || '');
    } else if (node.type === 'tag' || node.type === 'script' || node.type === 'style') {
      const tag = String(node.name || '').toLowerCase();
      const attrs = Object.entries(node.attribs || {});
      html += `<${tag}${attrString(attrs, bareBooleans)}>`;
      if (VOID_TAGS.has(tag)) continue;
      html += serializeNodes(node.children, { bareBooleans, rawParent: RAW_TEXT_TAGS.has(tag) });
      html += `</${tag}>`;
    } else if (node.type === 'comment') {
      html += `<!--${node.data || ''}-->`;
    }
  }
  return html;
}

function parseFragment(html) {
  return cheerio.load(String(html || ''), null, false).root()[0].children;
}

/* ── neutralizeHtml (utils.ts twin): defence in depth for block text ─────── */

const DANGEROUS_HTML_RE = /<\s*\/?\s*(script|style|iframe|frame|frameset|object|embed|applet|portal|svg|math|img|image|video|audio|source|picture|link|meta|base|form|input|button|select|textarea|template|noscript)\b|[\s/"'`]on[a-z]+\s*=|&(?:#|colon|tab|newline)|data\s*:\s*text\/html/i;
const DANGEROUS_SCHEME_RE = /javascript:|vbscript:/i;
const NEUTRALIZE_DROP_WHOLE = new Set([
  'script', 'style', 'noscript', 'iframe', 'object', 'embed', 'template', 'head', 'title',
  'img', 'image', 'svg', 'math', 'video', 'audio', 'source', 'picture', 'canvas', 'link', 'meta', 'base',
  'form', 'input', 'textarea', 'button', 'select', 'frame', 'frameset', 'applet', 'portal',
]);

function looksDangerous(html) {
  return DANGEROUS_HTML_RE.test(html) || DANGEROUS_SCHEME_RE.test(html.replace(/[\u0000- ]+/g, ''));
}

/** Removes what can run or load; text with nothing suspicious is returned as it is. */
function neutralizeHtml(html) {
  if (!html || !looksDangerous(String(html))) return html || '';
  const nodes = parseFragment(html);
  const walk = (list) => list.filter((node) => {
    if (node.type === 'comment' || node.type === 'directive' || node.type === 'cdata') return false;
    if (node.type === 'script' || node.type === 'style') return false;
    if (node.type !== 'tag') return true;
    if (NEUTRALIZE_DROP_WHOLE.has(String(node.name).toLowerCase())) return false;
    for (const [nameRaw, value] of Object.entries(node.attribs || {})) {
      const name = nameRaw.toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') delete node.attribs[nameRaw];
      else if (['href', 'src', 'xlink:href', 'action'].includes(name)) {
        if (!sanitizeHref(value)) delete node.attribs[nameRaw];
      } else if (name === 'style' && /expression\s*\(|url\s*\(\s*['"]?\s*javascript:/i.test(value)) {
        delete node.attribs[nameRaw];
      }
    }
    node.children = walk(node.children || []);
    return true;
  });
  return serializeNodes(walk(nodes));
}

/* ── Embeds ──────────────────────────────────────────────────────────────── */

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/** The video id of a YouTube watch, short, embed or youtu.be URL, or ''. */
function youtubeId(...urls) {
  for (const raw of urls) {
    let u;
    try { u = new URL(String(raw || '')); } catch { continue; }
    const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
    const parts = u.pathname.split('/').filter(Boolean);
    let id = '';
    if (host === 'youtu.be') id = parts[0] || '';
    else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      if (parts[0] === 'watch') id = u.searchParams.get('v') || '';
      else if (['embed', 'shorts', 'live', 'v'].includes(parts[0])) id = parts[1] || '';
    }
    if (YOUTUBE_ID.test(id)) return id;
  }
  return '';
}

const YOUTUBE_EMBED_SRC = /^https:\/\/www\.youtube-nocookie\.com\/embed\/[A-Za-z0-9_-]{11}$/;

function linkParagraph(url) {
  return `<p><a href="${escapeHtmlAttr(url)}">${escapeHtmlText(url)}</a></p>`;
}

/** An embed in the CMS body: a privacy-friendly YouTube iframe when allowed, otherwise a link. */
function cmsEmbedHtml(embedData, { allowEmbeds, warn }) {
  const isYoutube = embedData.embedType === 'youtube';
  const target = isYoutube && embedData.embedUrl ? embedData.embedUrl : embedData.url;
  if (!/^https?:\/\//i.test(sanitizeHref(target))) {
    warn(WARN.embedUnsafe);
    return '';
  }
  if (isYoutube) {
    const id = youtubeId(embedData.embedUrl, embedData.url);
    if (id && allowEmbeds) {
      // The referrer policy matters: YouTube refuses to play an embed that
      // sends no referrer at all.
      return `<iframe src="https://www.youtube-nocookie.com/embed/${id}" width="100%" style="aspect-ratio:16/9;border:none" title="YouTube video" allow="accelerometer;autoplay;clipboard-write;encrypted-media;gyroscope;picture-in-picture" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>`;
    }
    warn(allowEmbeds ? WARN.embedLink : WARN.youtubeLink);
    const watch = /^https?:\/\//i.test(sanitizeHref(embedData.url)) ? sanitizeHref(embedData.url)
      : (id ? `https://www.youtube.com/watch?v=${id}` : sanitizeHref(target));
    return linkParagraph(watch);
  }
  const url = sanitizeHref(embedData.url);
  if (!/^https?:\/\//i.test(url)) {
    warn(WARN.embedUnsafe);
    return '';
  }
  if (embedData.embedType !== 'twitter') warn(WARN.embedLink);
  return linkParagraph(url);
}

/* ── The renderer (utils.ts blocksToHtml body, non-annotate) ─────────────── */

const FALLBACK_TAG_DENY = /^(script|style|iframe|object|embed|svg|math|template|noscript|link|meta|base|form|input|button|textarea|select)$/;
const CMS_TEXT_TAGS = new Set(['p', 'h2', 'h3', 'h4', 'h5', 'h6']);

/**
 * The body lines. Without `cms` the output is the editor's export, byte for
 * byte. With `cms`: images call onImage(block) for their src, `skipIndex`
 * (the featured image) and h1/TOC blocks are left out, and embeds, CTAs and
 * blocks with missing structured data take the CMS rule.
 */
function renderLines(blocks, opts = {}) {
  const cms = opts.cms === true;
  const warn = opts.warn || (() => {});
  const siteOrigin = cms ? '' : String(opts.siteOrigin || '');
  const headingIds = exportHeadingIds(blocks);
  const heroImage = heroImageIndex(blocks);
  const lines = [];
  const listStack = [];
  let liOpen = false;

  const closeLi = () => { if (liOpen) { lines.push('</li>'); liOpen = false; } };
  const flushLists = () => {
    closeLi();
    while (listStack.length > 0) {
      const s = listStack.pop();
      lines.push(s.tag === 'ul' ? '</ul>' : '</ol>');
      if (listStack.length > 0) lines.push('</li>');
    }
  };

  blocks.forEach((b, blockIndex) => {
    if (b.type === 'li' || b.type === 'ol') {
      const indent = b.indent || 0;
      const tag = b.type === 'li' ? 'ul' : 'ol';
      const kind = b.type === 'ol' ? 'ol' : (b.type === 'li' && typeof b.checked === 'boolean') ? 'task' : 'ul';

      // Close lists deeper than this indent, and the <li> each one sat in.
      while (listStack.length > 0 && listStack[listStack.length - 1].indent > indent) {
        closeLi();
        const popped = listStack.pop();
        lines.push(popped.tag === 'ul' ? '</ul>' : '</ol>');
        if (listStack.length > 0) lines.push('</li>');
        liOpen = false;
      }
      // Same level, different kind of list: a checklist never merges with bullets.
      if (listStack.length > 0 && listStack[listStack.length - 1].indent === indent && listStack[listStack.length - 1].kind !== kind) {
        closeLi();
        const popped = listStack.pop();
        lines.push(popped.tag === 'ul' ? '</ul>' : '</ol>');
        if (listStack.length > 0) lines.push('</li>');
        liOpen = false;
      }
      if (listStack.length === 0 || listStack[listStack.length - 1].indent < indent) {
        // A deeper list goes inside the open <li>.
        lines.push(kind === 'task' ? '<ul class="contains-task-list">' : tag === 'ul' ? '<ul>' : '<ol>');
        listStack.push({ tag, kind, indent });
      } else {
        closeLi();
      }
      lines.push(kind === 'task'
        ? `<li class="task-list-item"><input type="checkbox" disabled${b.checked ? ' checked' : ''}> ${neutralizeHtml(b.text || '')}`
        : `<li>${neutralizeHtml(b.text || '')}`);
      liOpen = true;
      return;
    }

    flushLists();

    if (b.type === 'img') {
      if (cms && blockIndex === opts.skipIndex) return; // it is the featured image
      let imgSrc;
      if (cms) {
        const raw = String(b.src || '').trim();
        if (!raw) { warn(WARN.imageEmpty); return; }
        if (!exportImageSrc(raw, '')) { warn(WARN.imageUnsafe); return; }
        imgSrc = opts.onImage(b);
      } else {
        imgSrc = exportImageSrc(b.src, siteOrigin);
      }
      const w = Number(b.width);
      const pct = Number.isFinite(w) && w > 0 && w <= 100 ? w : 100;
      const iw = Number(b.intrinsicWidth);
      const ih = Number(b.intrinsicHeight);
      const align = b.align && b.align !== 'left' ? b.align : '';
      // 300x150 on an SVG is the browser's default box, not a real size.
      const bogusSvgSize = isSvgSrc(b.src) && b.intrinsicWidth === 300 && b.intrinsicHeight === 150;
      const dims = Number.isFinite(iw) && Number.isFinite(ih) && iw > 0 && ih > 0 && !bogusSvgSize
        ? ` width="${Math.round(iw)}" height="${Math.round(ih)}"`
        : '';
      const loading = imageLoadingAttrs(blockIndex === heroImage);
      const img = `<img src="${escapeHtmlAttr(imgSrc)}" alt="${escapeHtmlAttr(b.alt || '')}"${dims}${loading} style="width:${pct}%;max-width:100%;height:auto" />`;
      const captionHtml = b.caption ? `<figcaption>${escapeHtmlText(b.caption)}</figcaption>` : '';
      const content = `<figure>${img}${captionHtml}</figure>`;
      if (align === 'center') lines.push(`<div style="text-align:center">${content}</div>`);
      else if (align === 'right') lines.push(`<div style="text-align:right">${content}</div>`);
      else lines.push(content);
    } else if (b.type === 'quote') {
      lines.push(`<blockquote>${neutralizeHtml(b.text || '')}</blockquote>`);
    } else if (b.type === 'embed' && b.embedData && b.embedData.url) {
      if (cms) {
        const html = cmsEmbedHtml(b.embedData, { allowEmbeds: opts.allowEmbeds === true, warn });
        if (html) lines.push(html);
        return;
      }
      const safeSrc = (u) => escapeHtmlAttr(sanitizeHref(u));
      const isYoutube = b.embedData.embedType === 'youtube' && !!b.embedData.embedUrl;
      const embedTarget = isYoutube ? b.embedData.embedUrl : b.embedData.url;
      if (!/^https?:\/\//i.test(sanitizeHref(embedTarget))) {
        // An embed whose URL is not http(s) is left out.
      } else if (b.embedData.embedType === 'youtube' && b.embedData.embedUrl) {
        lines.push(`<iframe src="${safeSrc(b.embedData.embedUrl)}" width="100%" style="aspect-ratio:16/9;border:none;border-radius:8px" allow="accelerometer;autoplay;clipboard-write;encrypted-media;gyroscope;picture-in-picture" allowfullscreen></iframe>`);
      } else if (b.embedData.embedType === 'twitter') {
        lines.push(`<blockquote class="twitter-tweet"><a href="${safeSrc(b.embedData.url)}">${escapeHtmlText(b.embedData.url)}</a></blockquote>`);
      } else {
        lines.push(`<iframe src="${safeSrc(b.embedData.url)}" width="100%" height="400" style="border:none;border-radius:8px" sandbox="allow-scripts allow-same-origin allow-popups"></iframe>`);
      }
    } else if (b.type === 'toggle' && b.toggleData) {
      // Summary and content are plain text fields; content keeps its line breaks.
      const content = escapeHtmlText(b.toggleData.content || '').replace(/\n/g, '<br>');
      lines.push(`<details><summary>${escapeHtmlText(b.toggleData.summary)}</summary>${content}</details>`);
    } else if (b.type === 'faq' && b.faqItems) {
      const faqText = (s) => escapeHtmlText(String(s || '').trim()).replace(/\r?\n/g, '<br>');
      const filled = (s) => !!String(s || '').trim();
      const items = b.faqItems.filter((it) => it && (filled(it.question) || filled(it.answer)));
      if (items.length > 0) {
        if (exportsFaqHeading(blocks, blockIndex)) lines.push('<h2>FAQ</h2>');
        lines.push('<div>');
        items.forEach((item) => {
          lines.push(`<div>${filled(item.question) ? `<h3>${faqText(item.question)}</h3>` : ''}${filled(item.answer) ? `<p>${faqText(item.answer)}</p>` : ''}</div>`);
        });
        lines.push('</div>');
      }
    } else if (b.type === 'code' && b.codeData) {
      lines.push(`<pre><code class="language-${escapeHtmlAttr(b.codeData.language || '')}">${escapeHtmlText(b.codeData.code || '')}</code></pre>`);
    } else if (b.type === 'table' && b.tableData) {
      lines.push(tableHtml(b.tableData, cms));
    } else if (b.type === 'divider') {
      lines.push('<hr />');
    } else if (b.type === 'cta' && b.ctaData) {
      const ctaHref = exportCtaHref(b.ctaData.url);
      const heading = String(b.text || '').trim();
      if (heading) lines.push(`<p><strong>${escapeHtmlText(heading)}</strong></p>`);
      const desc = ctaDescription(b.ctaData);
      if (desc) lines.push(`<p>${escapeHtmlText(desc)}</p>`);
      const button = `<a href="${escapeHtmlAttr(ctaHref)}" style="display:inline-block;padding:12px 24px;background:#2b5be8;color:#fff;border-radius:8px;text-decoration:none;font-weight:700">${escapeHtmlText(b.ctaData.buttonText || 'Click here')}</a>`;
      if (!cms) lines.push(button);
      // A CMS body wants block-level content at the top level, and a "#"
      // button on a live post is a dead link.
      else if (ctaHref === '#') warn(WARN.ctaNoLink);
      else lines.push(`<p>${button}</p>`);
    } else if (b.type === 'toc') {
      if (cms) { warn(WARN.toc); return; }
      const toc = tocHtml(exportTocEntries(blocks, headingIds));
      if (toc) lines.push(toc);
    } else if (b.type === 'cta') {
      if ((b.text || '').trim()) lines.push(`<p><strong>${escapeHtmlText(b.text.trim())}</strong></p>`);
    } else if (cms) {
      cmsTextBlock(b, headingIds[blockIndex], lines, warn);
    } else {
      // The block type becomes the tag name, so it must be a plain name.
      const tag = /^[a-z][a-z0-9]{0,15}$/.test(String(b.type)) && !FALLBACK_TAG_DENY.test(String(b.type)) ? b.type : 'p';
      const hid = headingIds[blockIndex];
      lines.push(`<${tag}${hid ? ` id="${escapeHtmlAttr(hid)}"` : ''}>${neutralizeHtml(b.text || '')}</${tag}>`);
    }
  });
  flushLists();
  return lines;
}

/** A text block in the CMS profile. The h1 is the post title; a structured
 *  block whose data is missing keeps only its text, as a paragraph. */
function cmsTextBlock(b, hid, lines, warn) {
  const text = neutralizeHtml(b.text || '');
  if (b.type === 'h1') {
    if (String(b.text || '').trim()) warn(WARN.h1);
    return;
  }
  if (CMS_TEXT_TAGS.has(b.type)) {
    lines.push(`<${b.type}${hid ? ` id="${escapeHtmlAttr(hid)}"` : ''}>${text}</${b.type}>`);
    return;
  }
  if (b.type === 'code' && String(b.text || '').trim()) {
    lines.push(`<pre><code>${escapeHtmlText(b.text)}</code></pre>`);
    return;
  }
  if (stripHtml(text).trim()) lines.push(`<p>${text}</p>`);
}

function tableHtml(tableData, cms) {
  const { caption, columnAligns } = tableData;
  const fix = (c) => (cms ? cleanStoredTableCell(c) : c);
  const headers = (Array.isArray(tableData.headers) ? tableData.headers : []).map(fix);
  const rows = Array.isArray(tableData.rows) ? tableData.rows : null;
  const alignAttr = (i) => {
    const a = columnAligns && columnAligns[i];
    return a === 'center' || a === 'right' ? ` style="text-align:${a}"` : '';
  };
  const cellTag = (tag, c, i) => `<${tag}${alignAttr(i)}>${cellInlineHtml(c)}</${tag}>`;
  let t = '<table>';
  if (caption) t += `<caption>${escapeHtmlText(caption)}</caption>`;
  t += '<thead><tr>' + headers.map((h, i) => cellTag('th', h, i)).join('') + '</tr></thead><tbody>';
  if (rows) rows.forEach((row) => { t += '<tr>' + (Array.isArray(row) ? row : []).map((c, i) => cellTag('td', fix(c), i)).join('') + '</tr>'; });
  t += '</tbody></table>';
  return t;
}

function tocHtml(entries) {
  if (entries.length === 0) return '';
  const out = ['<nav>', '<ul>'];
  let open = false;
  let sub = false;
  entries.forEach((e) => {
    const link = `<a href="#${escapeHtmlAttr(e.id)}">${escapeHtmlText(e.text)}</a>`;
    if (e.level === 2) {
      if (sub) { out.push('</ul>'); sub = false; }
      if (open) out.push('</li>');
      out.push(`<li>${link}`);
      open = true;
    } else if (open) {
      if (!sub) { out.push('<ul>'); sub = true; }
      out.push(`<li>${link}</li>`);
    } else {
      out.push(`<li>${link}</li>`);
    }
  });
  if (sub) out.push('</ul>');
  if (open) out.push('</li>');
  out.push('</ul>', '</nav>');
  return out.join('\n');
}

/* ── CMS allowlist pass ──────────────────────────────────────────────────── */

const CMS_ALLOWED_TAGS = new Set([
  'p', 'h2', 'h3', 'h4', 'h5', 'h6', 'a', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'strike', 'code', 'pre',
  'br', 'span', 'sub', 'sup', 'mark', 'blockquote', 'ul', 'ol', 'li', 'figure', 'figcaption', 'img', 'table',
  'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'hr', 'details', 'summary', 'div', 'input', 'iframe',
]);
// Removed with their content: they run, load or submit something.
const CMS_DROP_WHOLE = new Set([
  'script', 'style', 'noscript', 'frame', 'frameset', 'object', 'embed', 'applet', 'template', 'head', 'title',
  'meta', 'link', 'base', 'svg', 'math', 'image', 'picture', 'source', 'video', 'audio', 'track', 'canvas',
  'form', 'textarea', 'select', 'option', 'button', 'xmp', 'plaintext', 'noembed', 'noframes', 'param', 'portal',
]);
const CMS_STYLE_PROPS = new Set([
  'color', 'background-color', 'background', 'font-weight', 'font-style', 'font-size', 'text-decoration',
  'text-decoration-line', 'display', 'padding', 'border-radius', 'vertical-align', 'text-align', 'width',
  'max-width', 'height', 'border', 'aspect-ratio',
]);
// The same plain-value rule as the save-path sanitizer (sanitizeBlockHtml.js).
const SAFE_STYLE_VALUE = /^(?:[a-z0-9#%.\-\s,]+|(?:rgba?|hsla?)\([\d\s.,%]+\)|var\(--[a-z0-9-]+\))+$/i;
const DANGEROUS_CSS = /url\s*\(|expression\s*\(|javascript:|vbscript:|behavior\s*:|-moz-binding|@import|\\|\/\*|<|>/i;
const SAFE_TARGETS = new Set(['_blank', '_self', '_parent', '_top']);
const TOKEN_SRC = /^sr-img:\d+$/;

function cmsStyle(raw) {
  const kept = [];
  for (const d of String(raw || '').split(';')) {
    const i = d.indexOf(':');
    if (i < 0) continue;
    const prop = d.slice(0, i).trim().toLowerCase();
    const value = d.slice(i + 1).trim();
    if (!CMS_STYLE_PROPS.has(prop) || !value || DANGEROUS_CSS.test(value)) continue;
    const ok = prop === 'aspect-ratio' ? /^\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?$/.test(value) : SAFE_STYLE_VALUE.test(value);
    if (ok) kept.push(`${prop}:${value}`);
  }
  return kept.join(';');
}

/** The value an attribute keeps in a CMS body, or null when it is dropped. */
function cmsAttr(tag, name, value, opts) {
  if (name === 'class') return /^[a-z0-9_\s-]*$/i.test(value) && value.trim() ? value : null;
  if (name === 'title') return value;
  if (name === 'style') return cmsStyle(value) || null;
  if (name === 'id') return /^h[2-6]$/.test(tag) && /^[\p{L}\p{M}\p{N}_-]+$/u.test(value) ? value : null;
  switch (tag) {
    case 'a':
      if (name === 'href') return sanitizeHref(value) || null;
      if (name === 'target') return SAFE_TARGETS.has(value.toLowerCase()) ? value : null;
      if (name === 'rel') return /^[a-z\s-]*$/i.test(value) ? value : null;
      return null;
    case 'img':
      if (name === 'src') return TOKEN_SRC.test(value) ? value : null;
      if (name === 'alt') return value;
      if (name === 'width' || name === 'height') return /^\d{1,5}$/.test(value) ? value : null;
      if (name === 'loading') return /^(lazy|eager)$/.test(value) ? value : null;
      if (name === 'decoding') return /^(async|sync|auto)$/.test(value) ? value : null;
      if (name === 'fetchpriority') return /^(high|low|auto)$/.test(value) ? value : null;
      return null;
    case 'input':
      if (name === 'type') return value.toLowerCase() === 'checkbox' ? 'checkbox' : null;
      return name === 'disabled' || name === 'checked' ? '' : null;
    case 'iframe':
      if (!opts.allowEmbeds) return null;
      if (name === 'src') return YOUTUBE_EMBED_SRC.test(value) ? value : null;
      if (name === 'width' || name === 'height') return /^\d{1,4}%?$/.test(value) ? value : null;
      if (name === 'allow') return /^[a-z\-;\s]*$/i.test(value) ? value : null;
      if (name === 'referrerpolicy') return value === 'strict-origin-when-cross-origin' ? value : null;
      if (name === 'allowfullscreen') return '';
      return null;
    default:
      return null;
  }
}

/** Whether an element may stay once its attributes are filtered. */
function cmsElementOk(tag, attrs, opts) {
  const has = (n) => attrs.some(([k]) => k === n);
  if (tag === 'img') return has('src');
  if (tag === 'input') return has('type');
  if (tag === 'iframe') return opts.allowEmbeds && has('src');
  return true;
}

function cmsWalk(nodes, opts, inPre) {
  let html = '';
  for (const node of nodes || []) {
    if (node.type === 'text') {
      // Outside <pre> a line break is only whitespace to the browser, but
      // wpautop would turn it into <br> or a new paragraph.
      const data = node.data || '';
      html += escText(inPre ? data : data.replace(/\r\n?|\n/g, ' '));
      continue;
    }
    if (node.type !== 'tag') continue; // script, style, comments, directives
    const tag = String(node.name || '').toLowerCase();
    if (CMS_DROP_WHOLE.has(tag)) continue;
    if (!CMS_ALLOWED_TAGS.has(tag)) {
      html += cmsWalk(node.children, opts, inPre);
      continue;
    }
    const attrs = [];
    for (const [nameRaw, value] of Object.entries(node.attribs || {})) {
      const kept = cmsAttr(tag, nameRaw.toLowerCase(), String(value), opts);
      if (kept !== null) attrs.push([nameRaw.toLowerCase(), kept]);
    }
    if (!cmsElementOk(tag, attrs, opts)) continue;
    if (tag === 'a' && !attrs.some(([n]) => n === 'href')) {
      // An anchor whose href was refused becomes its text.
      html += cmsWalk(node.children, opts, inPre);
      continue;
    }
    html += `<${tag}${attrString(attrs, true)}>`;
    if (VOID_TAGS.has(tag)) continue;
    if (tag !== 'iframe') html += cmsWalk(node.children, opts, inPre || tag === 'pre');
    html += `</${tag}>`;
  }
  return html;
}

/**
 * The final allowlist pass for a CMS body: no script/style, no on* handlers,
 * no javascript: URLs, no data-sr-* markers, no iframe except the allowed
 * YouTube embed, image src only as an sr-img token. No line breaks outside <pre>.
 */
function sanitizeCmsHtml(html, { allowEmbeds = false } = {}) {
  if (!html) return '';
  return cmsWalk(parseFragment(html), { allowEmbeds }, false);
}

/* ── Public API ──────────────────────────────────────────────────────────── */

function plainBlock(b) {
  return b && typeof b.toObject === 'function' ? b.toObject() : b;
}

function blocksOf(content) {
  const list = Array.isArray(content) ? content : (content && content.blocks);
  return (Array.isArray(list) ? Array.from(list) : []).map(plainBlock).filter((b) => b && typeof b === 'object' && typeof b.type === 'string');
}

function positiveInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function imageEntry(b, token) {
  const bogusSvgSize = isSvgSrc(b.src) && b.intrinsicWidth === 300 && b.intrinsicHeight === 150;
  return {
    token,
    src: String(b.src || '').trim(),
    alt: typeof b.alt === 'string' ? b.alt : '',
    caption: typeof b.caption === 'string' ? b.caption : '',
    width: bogusSvgSize ? null : positiveInt(b.intrinsicWidth),
    height: bogusSvgSize ? null : positiveInt(b.intrinsicHeight),
    blockId: b.id || null,
  };
}

/**
 * The editor's published body HTML for these blocks (no CMS profile), lines
 * joined with "\n" exactly as blocksToHtml writes them between <body> tags.
 * Used by the parity fixture.
 */
function renderBodyHtml(blocks, { siteOrigin = '' } = {}) {
  return renderLines(blocksOf(blocks), { siteOrigin }).join('\n');
}

/**
 * The CMS post body.
 * @param {object|Array} content a Content doc (lean or hydrated) or a blocks array
 * @param {object} [opts]
 * @param {string} [opts.provider] the adapter id; accepted for the call
 *   shape, the output does not depend on it (allowEmbeds carries the rule)
 * @param {boolean} [opts.featuredFromFirstImage=true] the hero image becomes the featured image
 * @param {boolean} [opts.allowEmbeds=false] YouTube as an iframe (WordPress, HubSpot)
 * @returns {{ html: string, images: object[], featuredImage: object|null, warnings: string[] }}
 */
function renderForCms(content, { featuredFromFirstImage = true, allowEmbeds = false } = {}) {
  const blocks = blocksOf(content);
  const warnings = [];
  const warn = (msg) => { if (!warnings.includes(msg)) warnings.push(msg); };

  let featuredImage = null;
  let skipIndex = -1;
  const hero = heroImageIndex(blocks);
  if (featuredFromFirstImage && hero >= 0 && exportImageSrc(blocks[hero].src, '')) {
    featuredImage = imageEntry(blocks[hero], FEATURED_TOKEN);
    skipIndex = hero;
  }

  const images = [];
  const onImage = (b) => {
    const token = `${TOKEN_PREFIX}${images.length}`;
    images.push(imageEntry(b, token));
    return token;
  };
  const lines = renderLines(blocks, { cms: true, allowEmbeds: allowEmbeds === true, skipIndex, onImage, warn });
  const html = sanitizeCmsHtml(lines.join(''), { allowEmbeds: allowEmbeds === true });

  const total = images.length + (featuredImage ? 1 : 0);
  if (total > MAX_IMAGES) warn(`This article has ${total} images. Only the first ${MAX_IMAGES} are sent.`);
  return { html, images, featuredImage, warnings };
}

module.exports = {
  renderForCms,
  renderBodyHtml,
  sanitizeCmsHtml,
  heroImageIndex,
  serializeNodes,
  parseFragment,
  youtubeId,
  slugify,
  TOKEN_PREFIX,
  FEATURED_TOKEN,
  MAX_IMAGES,
  WARN,
};
