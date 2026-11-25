/**
 * Conformance / drift detection — Express-side mirror of Go's
 * internal/engine/conformance.ComputeDrift.
 *
 * Both implementations use the same severity ladder so the UI doesn't
 * need branching code per source. Express uses markdownToBlocks (block-
 * parser-based) so fenced code blocks, list items, etc. don't bleed
 * into heading detection. The join key between plan and document is
 * driftKey, the port of Go's mdsection.H2Key.
 *
 * Severity ladder:
 *   violation: missing planned section
 *   violation: word budget <50% or >150% of target
 *   warning:   unplanned H2 section in doc not present in plan (informational:
 *              never blocks completion, see blockingDrift)
 *   warning:   word budget 20-50% off target
 *   info:      word budget 10-20% off target
 *
 * QA B64 parity with the engine (conformance.go + strategy_execute.go):
 *   (a) a planned section's word count includes its non-planned sub-sections;
 *   (b) heading keys are Unicode-aware (Thai headings no longer share one key);
 *   (c) a planned section is judged against the headings at ITS level when the
 *       document has any, and only a repeat at that level is a repeated
 *       planned section;
 *   (d) unplanned sections and repeats among the writer's own sections do not
 *       block completion (`blocking` / blockingDrift).
 *
 * v6 finish rule (engine openDrift): word length no longer keeps a draft from
 * being finished. Only a stub (under STUB_UNDERSHOOT_PERCENT of the budget), a
 * missing planned section or a repeated planned section do. That is
 * openDrift(); blockingDrift and the severity ladder above are unchanged.
 *
 * Returns: { ok, violations: [{type, sectionId?, heading?, severity, detail}], blocking, summary }
 */

const { markdownToBlocks, stripHtml } = require('./markdownToBlocks');
const { slugify } = require('./contextFs/slug');

function plainText(htmlOrText) {
  if (!htmlOrText) return '';
  // markdownToBlocks emits HTML-inlined text. Strip tags for word counting.
  return typeof stripHtml === 'function' ? stripHtml(htmlOrText) : String(htmlOrText);
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LETTER_DIGIT_RE = /[\p{L}\p{Nd}]/u;

/**
 * Port of Go's state.CountWords: a run of letters/digits in any script is one
 * word; each CJK character is one word. Identical to the old [A-Za-z0-9]+
 * count for ASCII text.
 */
function countWords(text) {
  if (!text) return 0;
  let count = 0;
  let inWord = false;
  for (const ch of String(text)) {
    if (CJK_RE.test(ch)) {
      if (inWord) {
        count++;
        inWord = false;
      }
      count++;
      continue;
    }
    if (LETTER_DIGIT_RE.test(ch)) {
      inWord = true;
      continue;
    }
    if (inWord) {
      count++;
      inWord = false;
    }
  }
  if (inWord) count++;
  return count;
}

const FOREIGN_RE = /[^\x00-\x7F]/;
const FOREIGN_WORD_RE = /[\p{L}\p{Nd}\p{M}]/u;

/**
 * Port of Go's mdsection.H2Key: the identity the plan and the document are
 * joined on. The slug for Latin headings; the full lower-cased text for
 * headings with letters in another script, whose slug is empty or keeps only
 * stray Latin words ("GEO คืออะไร" and "ทำไม GEO สำคัญ" both slug to "geo").
 */
function driftKey(heading) {
  const h = String(heading || '').trim();
  let foreign = false;
  for (const ch of h) {
    if (FOREIGN_RE.test(ch) && FOREIGN_WORD_RE.test(ch)) {
      foreign = true;
      break;
    }
  }
  if (!foreign) {
    const k = slugify(h);
    if (k) return k;
  }
  return 'text:' + h.split(/\s+/).filter(Boolean).join(' ').toLowerCase();
}

/**
 * Parse the document into a flat list of section snapshots.
 * Returns: [{ level, heading, slug, wordCount }, ...]
 *
 * Default slicing rule: a section starts at every h1-h3 heading; deeper
 * headings (h4-h6) stay inside the current section.
 *
 * With { allLevels: true } every heading (h1-h6) starts a section, which is
 * how Go's parseDocOutline slices; computeDrift uses that and then rolls
 * sub-sections up into their parent the same way Go does.
 */
function parseDocSections(markdown, opts) {
  const maxLevel = opts && opts.allLevels ? 6 : 3;
  // QA R5 B98 review: no FAQ block. "## FAQ" followed directly by "### Q?"
  // items became one heading-less faq block, so a planned FAQ written that way
  // (the shape the engine now writes) read as a missing section and the
  // soft-stop fallback could never call such a draft complete. The engine's
  // parser reads those lines as headings; so does this one now.
  const blocks = markdownToBlocks(markdown, { faqBlocks: false });
  const sections = [];
  let current = null;

  for (const b of blocks) {
    const headingMatch = /^h([1-6])$/.exec(b.type);
    if (headingMatch) {
      const level = Number(headingMatch[1]);
      if (level <= maxLevel) {
        if (current) sections.push(current);
        const headingText = plainText(b.text).trim();
        current = {
          level,
          heading: headingText,
          slug: driftKey(headingText),
          wordCount: 0,
        };
      }
      // Heading text (boundary OR sub-heading) does NOT count toward
      // the section's word budget — Go's parser excludes heading text
      // for budget-rule parity. Skip the word-count branch below.
      continue;
    }
    if (!current) continue; // text before first heading: ignore
    current.wordCount += countWords(plainText(b.text || ''));
  }
  if (current) sections.push(current);
  return sections;
}

/**
 * Compute drift between a document (markdown) and a plan (Mongoose doc
 * or POJO). Mirrors Go's ComputeDrift output exactly.
 */
function computeDrift(documentMarkdown, plan) {
  if (!plan || !Array.isArray(plan.sections) || plan.sections.length === 0) {
    return { ok: true, violations: [], blocking: [], summary: '' };
  }

  // Empty doc but plan exists — every planned section is missing.
  if (!documentMarkdown || !String(documentMarkdown).trim()) {
    const violations = plan.sections.map((ps) => ({
      type: 'missing_section',
      sectionId: ps.id,
      heading: ps.heading,
      severity: 'violation',
      detail: `Section "${ps.heading}" is in the plan but absent from the document.`,
    }));
    return { ok: false, violations, blocking: blockingDrift(violations), summary: summarize(violations) };
  }

  const docSections = parseDocSections(documentMarkdown, { allLevels: true });

  // QA B64 (a): a planned section's words include its own sub-sections. A
  // sub-heading that is itself a planned section keeps its own words (and
  // those of anything nested under it).
  const plannedKeys = new Set(plan.sections.map((ps) => driftKey(ps.heading || '')));
  for (let i = 0; i < docSections.length; i++) {
    for (let j = i + 1; j < docSections.length && docSections[j].level > docSections[i].level; j++) {
      if (plannedKeys.has(docSections[j].slug)) {
        const lvl = docSections[j].level;
        while (j + 1 < docSections.length && docSections[j + 1].level > lvl) j++;
        continue;
      }
      docSections[i].wordCount += docSections[j].wordCount;
    }
  }

  // Per key and heading level: how many headings, and their words. A planned
  // section is judged against the headings at ITS level when there are any.
  const byLevel = new Map();
  for (const ds of docSections) {
    if (!byLevel.has(ds.slug)) byLevel.set(ds.slug, new Map());
    const levels = byLevel.get(ds.slug);
    const lt = levels.get(ds.level) || { count: 0, words: 0 };
    lt.count++;
    lt.words += ds.wordCount;
    levels.set(ds.level, lt);
  }
  const tally = (key, level) => (byLevel.get(key) && byLevel.get(key).get(level)) || { count: 0, words: 0 };

  // Duplicate headings: coalesce word counts + emit a warning per dup.
  // Mirrors Go's Bug #5 fix.
  const docBySlug = new Map();
  const violations = [];
  for (const ds of docSections) {
    if (docBySlug.has(ds.slug)) {
      const existing = docBySlug.get(ds.slug);
      existing.wordCount += ds.wordCount;
      violations.push({
        type: 'duplicate_section',
        heading: ds.heading,
        severity: 'warning',
        detail: `Section "${ds.heading}" appears more than once in the document. Merge or rename one of them.`,
      });
      continue;
    }
    docBySlug.set(ds.slug, { ...ds });
  }

  const planSlugs = new Set();

  for (const ps of plan.sections) {
    const slug = driftKey(ps.heading || '');
    planSlugs.add(slug);
    let planLevel = Number(ps.headingLevel) || 0;
    if (planLevel < 2 || planLevel > 3) planLevel = 2;
    const atLevel = tally(slug, planLevel);

    // QA B64 (c): only a repeat at the planned heading level is a repeated
    // PLANNED section (repairable, so it blocks). "### Pricing" under each
    // tool of a listicle is not a second copy of a planned "## Pricing".
    for (const v of violations) {
      if (v.type === 'duplicate_section' && !v.sectionId && atLevel.count >= 2 && driftKey(v.heading) === slug) {
        v.sectionId = ps.id;
        v.detail = `Section "${ps.heading}" appears more than once in the document. Call ReplaceSection with that heading once: it keeps one copy and removes the repeats.`;
      }
    }

    const found = docBySlug.get(slug);
    if (!found) {
      violations.push({
        type: 'missing_section',
        sectionId: ps.id,
        heading: ps.heading,
        severity: 'violation',
        detail: `Section "${ps.heading}" is in the plan but absent from the document.`,
      });
      continue;
    }
    const ds = { ...found };
    if (atLevel.count > 0) ds.wordCount = atLevel.words;
    if (ps.wordTarget && ps.wordTarget > 0) {
      const before = violations.length;
      const ratio = ds.wordCount / ps.wordTarget;
      const delta = Math.abs(ratio - 1);
      if (ratio < 0.5) {
        violations.push({
          type: 'word_budget_undershoot',
          sectionId: ps.id,
          heading: ps.heading,
          severity: 'violation',
          detail: `Section "${ps.heading}" has ${ds.wordCount} words but target is ${ps.wordTarget} (<50% of target).`,
        });
      } else if (ratio > 1.5) {
        violations.push({
          type: 'word_budget_overshoot',
          sectionId: ps.id,
          heading: ps.heading,
          severity: 'violation',
          detail: `Section "${ps.heading}" has ${ds.wordCount} words but target is ${ps.wordTarget} (>150% of target).`,
        });
      } else if (delta > 0.2) {
        violations.push({
          type: 'word_budget_drift',
          sectionId: ps.id,
          heading: ps.heading,
          severity: 'warning',
          detail: `Section "${ps.heading}" has ${ds.wordCount} words vs target ${ps.wordTarget} (${Math.round(delta * 100)}% off).`,
        });
      } else if (delta > 0.1) {
        violations.push({
          type: 'word_budget_drift',
          sectionId: ps.id,
          heading: ps.heading,
          severity: 'info',
          detail: `Section "${ps.heading}" has ${ds.wordCount} words vs target ${ps.wordTarget} (${Math.round(delta * 100)}% off).`,
        });
      }
      // The finish gate (openDrift) needs the numbers: a stub or merely
      // short. Non-enumerable, like the engine's unexported fields, so the
      // wire shape and the parity fixture do not carry them.
      if (violations.length > before) {
        Object.defineProperty(violations[before], 'words', { value: ds.wordCount });
        Object.defineProperty(violations[before], 'target', { value: ps.wordTarget });
      }
    }
  }

  // Unplanned sections — only H2, dedup by key. H1 is the document title
  // (plans never include it); H3+ are sub-sections plans do not enumerate.
  const seenUnplanned = new Set();
  for (const ds of docSections) {
    if (ds.level !== 2) continue;
    if (planSlugs.has(ds.slug)) continue;
    if (seenUnplanned.has(ds.slug)) continue;
    seenUnplanned.add(ds.slug);
    violations.push({
      type: 'unplanned_section',
      heading: ds.heading,
      severity: 'warning',
      detail: `Section "${ds.heading}" is in the document but not in the approved plan.`,
    });
  }

  return {
    ok: violations.every((v) => v.severity !== 'violation'),
    violations,
    blocking: blockingDrift(violations),
    summary: summarize(violations),
  };
}

/**
 * Port of Go's blockingDrift (strategy_execute.go): the entries that keep a
 * draft from being complete. Dropped: info entries (inside the stated ±20%
 * tolerance), unplanned sections (the writer's own, informational only) and
 * repeats among the writer's own sections (no sectionId).
 */
function blockingDrift(violations) {
  return (violations || []).filter((v) => {
    if (v.severity === 'info') return false;
    if (v.type === 'unplanned_section') return false;
    if (v.type === 'duplicate_section' && !v.sectionId) return false;
    return true;
  });
}

/**
 * Port of Go's stubUndershootPercent (strategy_execute.go, v6): the one length
 * rule that still blocks finishing. A planned section holding less than this
 * share of its word budget is a stub, not a written section.
 */
const STUB_UNDERSHOOT_PERCENT = 40;

/**
 * Port of Go's advisoryDrift: drift that is shown but never blocks finishing.
 * Word length is a guide; only a stub still blocks.
 */
function advisoryDrift(v) {
  switch (v && v.type) {
    case 'word_budget_drift':
    case 'word_budget_overshoot':
      return true;
    case 'word_budget_undershoot': {
      const target = Number(v.target) || 0;
      const words = Number(v.words) || 0;
      return target <= 0 || words * 100 >= target * STUB_UNDERSHOOT_PERCENT;
    }
    default:
      return false;
  }
}

/**
 * Port of Go's openDrift: the finish gate of a draft. blockingDrift minus the
 * advisory length items, so only a stub, a missing planned section or a
 * repeated planned section keep a draft from being finished. The engine also
 * drops the length item of a section the model re-sent unchanged; that is
 * run-local state the backend never sees, so it is not mirrored here.
 */
function openDrift(violations) {
  return blockingDrift(violations).filter((v) => !advisoryDrift(v));
}

/**
 * Is the draft in `documentMarkdown` finished against `plan`? Every planned
 * section is written: no open drift. The backend's one rule for it: a draft
 * run that ended by itself goes back to chat mode on it (aiController), and
 * /plan/withdraw restores a finished draft the same way (QA R5 integration,
 * F3). An empty document or a plan without sections is not a finished draft.
 */
function isDraftComplete(documentMarkdown, plan) {
  if (typeof documentMarkdown !== 'string' || !documentMarkdown.trim()) return false;
  if (!plan || !Array.isArray(plan.sections) || plan.sections.length === 0) return false;
  return openDrift(computeDrift(documentMarkdown, plan).violations).length === 0;
}

function summarize(violations) {
  if (!violations.length) return '';
  let critical = 0, warn = 0, info = 0;
  for (const v of violations) {
    if (v.severity === 'violation') critical++;
    else if (v.severity === 'warning') warn++;
    else if (v.severity === 'info') info++;
  }
  const parts = [];
  if (critical) parts.push(`${critical} violation(s)`);
  if (warn) parts.push(`${warn} warning(s)`);
  if (info) parts.push(`${info} info`);
  return 'Plan drift: ' + parts.join(', ');
}

module.exports = {
  computeDrift, parseDocSections, summarize, blockingDrift, openDrift, advisoryDrift, isDraftComplete,
  STUB_UNDERSHOOT_PERCENT, driftKey, countWords,
};
