/**
 * QA R10: canonical URL and schema.org JSON-LD for the archive's HTML export
 * (exportService.contentToHtmlDoc). Mirrors the editor's HTML export
 * (suparank components/editor/exportJsonLd.ts): an Article with only known
 * facts, and no invented canonical. The archive renders the FAQ block as a
 * plain <dl> (no microdata), so its FAQPage is added here as JSON-LD.
 */
const { safeHref } = require('../utils/sanitizeBlockHtml');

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

function faqEntities(blocks) {
  const out = [];
  for (const b of blocks || []) {
    if (!b || b.type !== 'faq' || !Array.isArray(b.faqItems)) continue;
    for (const f of b.faqItems) {
      const q = String((f && f.question) || '').trim();
      const a = String((f && f.answer) || '').trim();
      // The answer text is required: half an item is no schema.org Question.
      if (q && a) out.push({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } });
    }
  }
  return out;
}

/** <script> tags for the head: Article (when there is a title) and FAQPage
 *  (when an FAQ block has a full question and answer). */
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

module.exports = { jsonForScript, canonicalUrlOf, contentJsonLd, faqEntities };
