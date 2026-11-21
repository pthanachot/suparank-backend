/**
 * B66: read a writer's explicit limits out of their own words.
 *
 * "/plan 6 to 8 sections, about 1,800 words" used to reach nobody: the text
 * was dropped, and even when typed as a message the model was told the
 * benchmark floor ("at least 12 sections") on every turn. The limits are now
 * parsed HERE, deterministically, and stored on the draft plan as
 * `constraints`, which both completeness validators honour. The model does not
 * have to notice them for them to bind.
 *
 * Deliberately narrow: only a number attached to "sections"/"headings" or to
 * "words" counts. Anything else returns null and the brief defaults apply.
 */

const NUM = '(\\d{1,3}(?:[,.]\\d{3})+|\\d+(?:\\.\\d+)?\\s*k|\\d+)';

function toInt(raw) {
  if (raw == null) return 0;
  let s = String(raw).toLowerCase().replace(/\s+/g, '');
  let mult = 1;
  if (s.endsWith('k')) { mult = 1000; s = s.slice(0, -1); } else { s = s.replace(/[,.](?=\d{3}\b)/g, ''); }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * mult) : 0;
}

const SECTION_WORD = '(?:sections?|headings?|h2s?)';
const UPPER = '(?:at most|no more than|not more than|maximum(?: of)?|max(?: of)?|up to|under|fewer than|less than|within)';
const LOWER = '(?:at least|minimum(?: of)?|min(?: of)?|no fewer than|more than|over)';

/**
 * @param {string} text the writer's message or slash-command arguments
 * @returns {{minSections?: number, maxSections?: number, targetWords?: number} | null}
 */
function parseWriterConstraints(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const t = text.toLowerCase();
  const out = {};

  // Sections: "6 to 8 sections", "6-8 sections", "between 6 and 8 sections"
  let m = t.match(new RegExp(`(\\d{1,2})\\s*(?:-|\u2013|\u2014|to|and|or)\\s*(\\d{1,2})\\s+(?:\\w+\\s+)?${SECTION_WORD}`));
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    out.minSections = Math.min(a, b);
    out.maxSections = Math.max(a, b);
  } else if ((m = t.match(new RegExp(`${UPPER}\\s+(\\d{1,2})\\s+(?:\\w+\\s+)?${SECTION_WORD}`)))) {
    out.maxSections = Number(m[1]);
  } else if ((m = t.match(new RegExp(`${LOWER}\\s+(\\d{1,2})\\s+(?:\\w+\\s+)?${SECTION_WORD}`)))) {
    out.minSections = Number(m[1]);
  } else if ((m = t.match(new RegExp(`(?:^|[^\\d.,])(\\d{1,2})\\s+(?:\\w+\\s+)?${SECTION_WORD}`)))) {
    // A bare "6 sections" means exactly six.
    out.minSections = Number(m[1]);
    out.maxSections = Number(m[1]);
  } else if ((m = t.match(/(\d{1,2})\s*(?:-|\u2013|ถึง)\s*(\d{1,2})\s*หัวข้อ/))) {
    // Thai: "6-8 หัวข้อ", "6 ถึง 8 หัวข้อ"
    out.minSections = Math.min(Number(m[1]), Number(m[2]));
    out.maxSections = Math.max(Number(m[1]), Number(m[2]));
  } else if ((m = t.match(/ไม่เกิน\s*(\d{1,2})\s*หัวข้อ/))) {
    out.maxSections = Number(m[1]);
  } else if ((m = t.match(/(?:^|[^\d.,])(\d{1,2})\s*หัวข้อ/))) {
    out.minSections = Number(m[1]);
    out.maxSections = Number(m[1]);
  }

  // Words: "1,800 words", "1.8k words", "under 2000 words", "1500-1800 words"
  const range = t.match(new RegExp(`${NUM}\\s*(?:-|\u2013|\u2014|to)\\s*${NUM}\\s*words`));
  if (range) {
    // The ceiling is the limit the writer cares about; the validator allows
    // 10% either side, so aim at the middle of the range.
    const lo = toInt(range[1]);
    const hi = toInt(range[2]);
    if (lo > 0 && hi > 0) out.targetWords = Math.round((lo + hi) / 2);
  } else {
    const w = t.match(new RegExp(`${NUM}\\s*(?:-|\\s)?\\s*words?\\b`));
    if (w) {
      const n = toInt(w[1]);
      // Ignore per-section sizes ("250 words per section", "200 words each").
      const after = t.slice(w.index + w[0].length, w.index + w[0].length + 24);
      // Ignore a size given for ONE part of the article ("expand the intro to
      // 150 words", "make section 3 about 200 words"): that is an edit
      // request, not a length for the whole article.
      const before = t.slice(Math.max(0, w.index - 60), w.index).split(/[.!?\n;]/).pop();
      const onePart = /\b(?:section\s+\d+|(?:this|that|each|every|per|the\s+\w+)\s+section|intro(?:duction)?|conclusion|paragraph|faq|summary|meta description|title)\b/.test(before);
      if (n >= 100 && !onePart && !/^\s*(?:per|each|a|for each|in each)\b/.test(after)) out.targetWords = n;
    } else {
      // Thai: "1,800 คำ", "ประมาณ 1500 คำ". Not "คำถาม", "คำตอบ" and other
      // words that start with คำ, and not a per-section size.
      const th = t.match(new RegExp(`${NUM}\\s*คำ(?![\\u0e00-\\u0e7f])(?!\\s*ต่อ)`));
      if (th) {
        const n = toInt(th[1]);
        if (n >= 100) out.targetWords = n;
      }
    }
  }

  for (const k of Object.keys(out)) {
    if (!Number.isFinite(out[k]) || out[k] <= 0) delete out[k];
  }
  if (out.maxSections && out.maxSections > 60) delete out.maxSections;
  if (out.minSections && out.minSections > 60) delete out.minSections;
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Merge freshly parsed limits over what the plan already holds. A limit the
 * new message does not mention is kept; one it does mention replaces the old
 * value. Naming a section count clears the other bound of the old range, so
 * "make it 6 sections" after "8 to 10 sections" does not leave min 8, max 6.
 */
function mergeConstraints(existing, parsed) {
  const base = {
    minSections: (existing && existing.minSections) || 0,
    maxSections: (existing && existing.maxSections) || 0,
    targetWords: (existing && existing.targetWords) || 0,
  };
  if (!parsed) return base;
  if (parsed.minSections || parsed.maxSections) {
    base.minSections = parsed.minSections || 0;
    base.maxSections = parsed.maxSections || 0;
  }
  if (parsed.targetWords) base.targetWords = parsed.targetWords;
  return base;
}

function sameConstraints(a, b) {
  return ['minSections', 'maxSections', 'targetWords'].every((k) => ((a && a[k]) || 0) === ((b && b[k]) || 0));
}

/**
 * Record limits found in `text` on the content's draft (or proposed) plan.
 * Never throws: planning must start even if this write fails.
 *
 * @returns {Promise<object|null>} the constraints now on the plan, or null
 *   when nothing was stated or nothing could be saved.
 */
async function applyWriterConstraints(content, text, PlanModel) {
  try {
    const parsed = parseWriterConstraints(text);
    if (!parsed || !content || !content._id) return null;
    const Plan = PlanModel || require('../models/Plan');
    let plan = await Plan.findProposed(content._id);
    if (!plan) plan = await Plan.findDraft(content._id);
    if (!plan) return null;
    const next = mergeConstraints(plan.constraints, parsed);
    if (sameConstraints(plan.constraints, next)) return next;
    plan.constraints = next;
    await plan.save();
    return next;
  } catch (err) {
    console.error('[plan] could not record writer constraints:', err && err.message);
    return null;
  }
}

module.exports = { parseWriterConstraints, mergeConstraints, sameConstraints, applyWriterConstraints };
