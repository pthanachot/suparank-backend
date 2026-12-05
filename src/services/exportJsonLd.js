/**
 * QA R10: canonical URL and schema.org JSON-LD for the archive's HTML export
 * (exportService.contentToHtmlDoc). Mirrors the editor's HTML export
 * (suparank components/editor/exportJsonLd.ts): an Article with only known
 * facts, and no invented canonical. The archive renders the FAQ block as a
 * plain <dl> (no microdata), so its FAQPage is added here as JSON-LD.
 *
 * QA R11: the FAQPage also covers an FAQ written as headings (how the AI
 * writes one): under an H2-H6 that names an FAQ, each deeper heading is a
 * question and the text after it is the answer. Twin of the editor's faqPairs
 * (suparank components/editor/exportJsonLd.ts); the shared fixture
 * tests/fixtures/exportStructure/export-structure-r11.json pins both.
 */
const { safeHref } = require('../utils/sanitizeBlockHtml');
const { isFaqHeadingText } = require('./faqHeading');

/** JSON safe inside <script type="application/ld+json">: "<", ">" and "&"
 *  become \u escapes, so "</script>" in any field can never close the tag. */
function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** The article's real address (published URL, else the page being
 *  optimized), or '' when none is known. Never invented. */
function canonicalUrlOf(content) {
  for (const u of [content && content.publishedUrl, content && content.targetPageUrl]) {
    const s = typeof u === 'string' ? u.trim() : '';
    if (s && /^https?:\/\//i.test(s) && safeHref(s)) return s;
  }
  return '';
}

const CHAR_REF_NAMES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** The character references block text stores, decoded in one pass. Same
 *  set as the editor's decodeCharRefs: amp, lt, gt, quot, apos, nbsp and
 *  numeric ones; a numeric reference to no character stays as it is. */
function decodeCharRefs(s) {
  return String(s).replace(/&(?:(amp|lt|gt|quot|apos|nbsp)|#([0-9]+)|#[xX]([0-9a-fA-F]+));/gi, (m, name, dec, hex) => {
    if (name) return CHAR_REF_NAMES[name.toLowerCase()];
    const cp = dec ? parseInt(dec, 10) : parseInt(hex, 16);
    if (!(cp > 0 && cp <= 0x10ffff) || (cp >= 0xd800 && cp <= 0xdfff)) return m;
    return String.fromCodePoint(cp);
  });
}

/** Inline HTML as one line of text: a line break is a space, tags go. */
function inlineText(html) {
  return decodeCharRefs(String(html || '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

/** Blocks whose text is part of an answer under a question heading. */
const ANSWER_TYPES = new Set(['p', 'quote', 'li', 'ol']);

/**
 * The article's FAQ as { question, answer } pairs, in document order: every
 * FAQ block item with both a question and an answer, and, under an H2-H6 that
 * names an FAQ, each deeper heading with the text after it (up to the next
 * heading). The section ends at the next heading of the same or a higher
 * level. A question with no answer text is left out: schema.org needs it.
 */
function faqPairs(blocks) {
  const out = [];
  let faqLevel = 0; // the open FAQ heading's level, 0 outside an FAQ section
  let question = '';
  let answer = [];
  const flush = () => {
    if (question && answer.length) out.push({ question, answer: answer.join('\n') });
    question = '';
    answer = [];
  };
  for (const b of blocks || []) {
    if (!b) continue;
    if (b.type === 'faq') {
      flush();
      for (const f of Array.isArray(b.faqItems) ? b.faqItems : []) {
        const q = String((f && f.question) || '').trim();
        const a = String((f && f.answer) || '').trim();
        if (q && a) out.push({ question: q, answer: a });
      }
      continue;
    }
    const level = /^h([1-6])$/.exec(b.type);
    if (level) {
      const n = Number(level[1]);
      const text = inlineText(b.text);
      flush();
      if (faqLevel && n > faqLevel) { question = text; continue; }
      // The title (H1) is never the FAQ section (QA R5 E4).
      faqLevel = n >= 2 && isFaqHeadingText(text) ? n : 0;
      continue;
    }
    if (question && ANSWER_TYPES.has(b.type)) {
      const t = inlineText(b.text);
      if (t) answer.push(t);
    }
  }
  flush();
  return out;
}

function faqEntities(blocks) {
  return faqPairs(blocks).map((p) => ({ '@type': 'Question', name: p.question, acceptedAnswer: { '@type': 'Answer', text: p.answer } }));
}

/** <script> tags for the head: Article (when there is a title) and FAQPage
 *  (when the article has a full question and answer, faqPairs). */
function contentJsonLd(content, blocks, canonicalUrl) {
  const tags = [];
  const headline = String((content && content.title) || '').trim();
  if (headline) {
    const ld = { '@context': 'https://schema.org', '@type': 'Article', headline };
    const description = String(content.description || '').trim();
    if (description) ld.description = description;
    const modified = content.updatedAt ? new Date(content.updatedAt) : null;
    if (modified && !Number.isNaN(modified.getTime())) ld.dateModified = modified.toISOString();
    if (canonicalUrl) ld.mainEntityOfPage = canonicalUrl;
    if (typeof content.language === 'string' && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/i.test(content.language)) ld.inLanguage = content.language;
    tags.push(`<script type="application/ld+json">${jsonForScript(ld)}</script>`);
  }
  const faq = faqEntities(blocks);
  if (faq.length) {
    tags.push(`<script type="application/ld+json">${jsonForScript({ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq })}</script>`);
  }
  return tags.join('\n');
}

module.exports = { jsonForScript, canonicalUrlOf, contentJsonLd, faqEntities, faqPairs, decodeCharRefs };
