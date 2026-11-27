/**
 * Plan validator (v4 spec, M1).
 *
 * Three responsibilities:
 *   1. validateCompleteness(plan, brief) — gate for ExitPlanMode. Returns
 *      structured feedback the agent or UI can act on. Mirrors the existing
 *      seo.ValidateOutline pattern: empty failures array = pass.
 *
 *   2. validateOps(ops) — JSON Patch op whitelist. Only specific paths are
 *      writable; unknown paths reject. Prevents the model from mutating
 *      status, version, contentId, etc. directly.
 *
 *   3. matchQuote(quote, body) — citation match policy (v4, relaxed in v6):
 *      markdown emphasis ignored (bold/italic/strikethrough markers and code
 *      backticks), whitespace-normalized (collapse runs of whitespace to a
 *      single space, trim ends), case-sensitive, exact substring match. No
 *      fuzzy.
 *      matchAnchor(anchor, anchorsVersion, fileFrontmatter) — anchor id must
 *      exist AND anchors_version must match.
 *
 * Citation re-resolution (the /verify call) is implemented in contextFs at
 * M2 — this file only defines the matching policy used there. contextFs also
 * accepts a quote found in another readable context file (v6).
 */

// The word target rule (300 to 10,000), kept in one place on this side.
const { isTargetWordCount, MIN_TARGET_WORDS, MAX_TARGET_WORDS } = require('./writerConstraints');

// ─── 1. Completeness ──────────────────────────────────────────────────

// Evidence density floor. Both numbers are deliberately low: the gate exists
// to catch a plan that is thin everywhere, not to arbitrate how well-researched
// a reasonable plan is. Raising them without re-measuring against live runs is
// how plan mode becomes unpassable — the model burns its turn budget failing
// ExitPlanMode and the user sees no plan at all, which is strictly worse than a
// lightly-sourced one. See WRITING-PATHS-STATUS §5.5 for the measured baseline.
const MIN_EVIDENCE_PER_SECTION = 2;
const MIN_DISTINCT_SOURCES = 2;

/**
 * Identity of a citation, for counting purposes: what it points AT. Two refs
 * naming the same path and the same quote are one piece of evidence written
 * twice, however many array slots they occupy.
 *
 * Quote is whitespace-normalized (normalizeForQuoteMatch), so two refs that
 * would match the same text in the same file cannot be counted separately just
 * because one has a line break in it. Whitespace only, not the emphasis
 * stripping matchQuote also does: the engine's refIdentity
 * (plan_completeness.go) collapses whitespace only, and the two completeness
 * gates must count the same refs.
 */
function refIdentity(ref) {
  return [
    String((ref && ref.path) || ''),
    String((ref && ref.anchor) || ''),
    normalizeForQuoteMatch(ref && ref.quote),
  ].join('\0');
}

/**
 * How many DISTINCT citations one section rests on — its key points' evidence
 * plus the plan-level evidenceMap entry keyed by that section's id.
 *
 * Distinct, not a length sum: a section listing one citation twice has one
 * piece of evidence, and counting it as two would let the exact thinness this
 * floor exists to catch through. Measured: with a raw count, a plan whose every
 * section cited a single source twice passed the whole gate clean.
 */
function countSectionRefs(plan, section) {
  const seen = new Set();
  for (const kp of section.keyPoints || []) {
    for (const ref of kp.evidence || []) seen.add(refIdentity(ref));
  }
  const mapped = section.id && plan.evidenceMap ? plan.evidenceMap[section.id] : null;
  for (const ref of Array.isArray(mapped) ? mapped : []) seen.add(refIdentity(ref));
  return seen.size;
}

/**
 * Every ContextRef in the plan, from both homes. Mirrors the Go-side
 * collectRefs in tools/plan/exit.go — if one grows a third home for refs, so
 * must the other, or the two gates disagree about what the plan cites.
 */
function collectPlanRefs(plan) {
  const out = [];
  for (const section of plan.sections || []) {
    for (const kp of section.keyPoints || []) {
      if (Array.isArray(kp.evidence)) out.push(...kp.evidence);
    }
  }
  for (const refs of Object.values(plan.evidenceMap || {})) {
    if (Array.isArray(refs)) out.push(...refs);
  }
  return out;
}

// QA B100: these messages reach the WRITER (the approve and approvable
// endpoints, shown by the editor's "not ready to write yet" list). They are
// written for the writer: plain words, no field names, tool names or file
// formats, no em dashes. The rule ids are the contract (the parity fixture
// with plan_completeness.go pins them); the engine's own messages are the
// model's and live in Go.
const STRATEGIC_MESSAGES = {
  targetAudience: 'The plan does not say who the article is for yet.',
  angle: 'The plan does not have an angle yet.',
  thesis: 'The plan does not state the article\'s main point yet.',
};

// The plan's `origin` for the one-click outline /plan/fast builds (QA R6 N13).
const PLAN_ORIGIN_FAST = 'fast';
const isQuickOutline = (plan) => Boolean(plan && plan.origin === PLAN_ORIGIN_FAST);

const fmtWords = (n) => Number(n || 0).toLocaleString('en-US');
const fmtSources = (n) => `${n} source${n === 1 ? '' : 's'}`;

/**
 * Validate a Plan for ExitPlanMode readiness.
 *
 * @param {object} plan   — the Plan document (or POJO)
 * @param {object} brief  — optional ContentBrief from Mongo. Without it,
 *                          the section-count rule falls back to >= 3.
 * @returns {{ok: boolean, failures: Array<{rule: string, message: string}>}}
 */
function validateCompleteness(plan, brief) {
  const failures = [];

  if (!plan || typeof plan !== 'object') {
    return { ok: false, failures: [{ rule: 'shape', message: 'There is no plan to check yet.' }] };
  }

  // QA R6 N13: the /plan/fast outline (origin 'fast') is an outline, not a
  // researched plan. It is held to the outline rules (section count, the
  // writer's limits, unique headings, word targets, the word budget) and not
  // to the planning-depth rules (frame, approaches, risks, key points,
  // evidence), which it never has: "Write the draft" refused every one-click
  // outline with eight problems. Mirrors plan_completeness.go; the parity
  // fixture pins both.
  const quick = isQuickOutline(plan);

  // Strategic frame
  for (const field of ['targetAudience', 'angle', 'thesis']) {
    if (!quick && (!plan[field] || String(plan[field]).trim() === '')) {
      failures.push({ rule: `strategic.${field}`, message: STRATEGIC_MESSAGES[field] });
    }
  }

  // Alternatives — required once we're considering proposing
  if (quick) {
    // planning depth: not for a quick outline
  } else if (!Array.isArray(plan.alternatives) || plan.alternatives.length < 2) {
    failures.push({
      rule: 'alternatives.min',
      message: 'The plan should compare at least 2 approaches before it picks one.',
    });
  } else {
    const chosenCount = plan.alternatives.filter((a) => a.chosen).length;
    if (chosenCount !== 1) {
      failures.push({
        rule: 'alternatives.chosen',
        message: 'The plan should pick exactly one of its approaches.',
      });
    }
    plan.alternatives.forEach((alt, i) => {
      if (alt.chosen && (!alt.reason || alt.reason.trim() === '')) {
        failures.push({
          rule: `alternatives[${i}].reason`,
          message: 'The plan should say why it picked its approach.',
        });
      }
    });
  }

  // Risks
  if (!quick && (!Array.isArray(plan.risks) || plan.risks.length < 1)) {
    failures.push({ rule: 'risks.min', message: 'The plan should name at least one risk.' });
  }

  // Sections
  // A quick outline is built FROM the subtopics (repeats and the title
  // dropped), so the one-per-subtopic floor does not apply to it.
  let minSections = Math.max(
    3,
    !quick && Array.isArray(brief && brief.subtopics) ? brief.subtopics.length : 0
  );
  // B66: the writer's explicit limits beat the benchmark floor. Mirrors
  // plan_completeness.go; the parity fixture pins both.
  const constraints = (plan.constraints && typeof plan.constraints === 'object') ? plan.constraints : {};
  const posInt = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  const cMin = posInt(constraints.minSections);
  const cMax = posInt(constraints.maxSections);
  const cWords = posInt(constraints.targetWords);
  if (cMax > 0 && minSections > cMax) minSections = cMax;
  if (cMin > 0) minSections = cMax > 0 && cMin > cMax ? cMax : cMin;
  const sectionCount = Array.isArray(plan.sections) ? plan.sections.length : 0;
  if (cMax > 0 && sectionCount > cMax) {
    failures.push({
      rule: 'sections.max',
      message: `You asked for at most ${cMax} sections, and the plan has ${sectionCount}. Remove or merge sections.`,
    });
  }
  if (!Array.isArray(plan.sections) || plan.sections.length < minSections) {
    failures.push({
      rule: 'sections.min',
      message: `The plan needs at least ${minSections} sections (it has ${
        Array.isArray(plan.sections) ? plan.sections.length : 0
      }).`,
    });
  }

  // Duplicate section headings: each H2 should be unique. The Go-side drift
  // heuristic keys on slug(heading) to match doc → plan; duplicate headings
  // there would emit doubled word-budget violations. Catch the misconfig
  // here so it's blocked at ExitPlanMode instead of confusing the writer.
  if (Array.isArray(plan.sections) && plan.sections.length > 1) {
    const seen = new Set();
    plan.sections.forEach((section, i) => {
      const key = String(section && section.heading || '').trim().toLowerCase();
      if (!key) return;
      if (seen.has(key)) {
        failures.push({
          rule: `sections[${i}].heading.duplicate`,
          message: `Two sections are called "${section.heading}". Give each section its own heading.`,
        });
      } else {
        seen.add(key);
      }
    });
  }

  // Per-section: key points + word target + evidence on every key point
  (plan.sections || []).forEach((section, i) => {
    if (!quick && (!Array.isArray(section.keyPoints) || section.keyPoints.length === 0)) {
      failures.push({
        rule: `sections[${i}].keyPoints`,
        message: `Section "${section.heading || i + 1}" has no points planned yet.`,
      });
    }
    if (!section.wordTarget || section.wordTarget <= 0) {
      failures.push({
        rule: `sections[${i}].wordTarget`,
        message: `Section "${section.heading || i + 1}" needs a word target.`,
      });
    }
    if (quick) return; // key points and evidence are planning depth (see above)
    let missingEvidence = false;
    (section.keyPoints || []).forEach((kp, j) => {
      if (!Array.isArray(kp.evidence) || kp.evidence.length === 0) {
        missingEvidence = true;
        failures.push({
          rule: `sections[${i}].keyPoints[${j}].evidence`,
          message: `The point "${(kp.text || '').slice(0, 40)}" in section "${
            section.heading || i + 1
          }" has no source yet.`,
        });
      }
    });

    // Evidence density floor. The per-key-point rule above is satisfied by a
    // section with one key point carrying one citation, which is how a plan
    // could pass this gate while being barely researched: measured across
    // three passing runs, citation counts were 49, 13 and 37 over ten sections
    // — roughly 4.9, 1.3 and 3.7 per section. All three were "complete".
    //
    // Counting both homes for a ref matters: evidenceMap is keyed by section
    // id and is where the model puts section-level support that is not tied to
    // a single key point. Ignoring it would fail sections that are in fact
    // well-sourced.
    //
    // Skipped when the section already reported a more specific problem: a key
    // point with no evidence, or no key points at all. Stacking a second
    // complaint about the same section makes the feedback list harder to act
    // on, and the empty-section case is not hypothetical — the engine's
    // fast-plan pre-allocates every section with `keyPoints: []`, so without
    // this guard a ten-section fast plan opens with twenty failures instead of
    // ten, on the turn where the list is already longest.
    const noKeyPoints = !Array.isArray(section.keyPoints) || section.keyPoints.length === 0;
    if (!missingEvidence && !noKeyPoints) {
      const refs = countSectionRefs(plan, section);
      if (refs < MIN_EVIDENCE_PER_SECTION) {
        // QA B100: never "add another key point". Read as the fix, it grew
        // sections to 13 key points; a second source for a point it already
        // makes is the fix.
        failures.push({
          rule: `sections[${i}].evidence.density`,
          message:
            `Section "${section.heading || i + 1}" has ${fmtSources(refs)} and needs at least ` +
            `${MIN_EVIDENCE_PER_SECTION}. Ask the AI to back one of its points with a second source.`,
        });
      }
    }
  });

  // Source breadth. A plan can hit the per-section floor while quoting one
  // file over and over, which is restatement rather than research. This is a
  // floor against monoculture, not a quality lever: all three measured runs
  // drew on 2-4 distinct paths, so it is set where it catches the pathological
  // case without second-guessing runs that already look reasonable.
  if (!quick && Array.isArray(plan.sections) && plan.sections.length > 0) {
    const paths = new Set();
    for (const ref of collectPlanRefs(plan)) {
      if (ref && ref.path) paths.add(String(ref.path));
    }
    if (paths.size > 0 && paths.size < MIN_DISTINCT_SOURCES) {
      // Writer-facing (QA R5 B100 review): no internal context path.
      failures.push({
        rule: 'evidence.sources',
        message:
          'All of the plan\'s evidence comes from one source. ' +
          `A plan needs at least ${MIN_DISTINCT_SOURCES} different sources. Ask the AI to add one.`,
      });
    }
  }

  // Word budget — sum of section targets within 10% of brief target
  // B66: a word total the writer stated replaces the brief's target.
  const wordTarget = cWords > 0 ? cWords : ((brief && brief.targetWordCount) || 0);
  if (wordTarget > 0 && Array.isArray(plan.sections) && plan.sections.length > 0) {
    const sum = plan.sections.reduce((acc, s) => acc + (s.wordTarget || 0), 0);
    const target = wordTarget;
    const delta = Math.abs(sum - target);
    const allowed = target * 0.1;
    if (delta > allowed) {
      // QA B100: say WHOSE target it is and how to change it. A target read
      // from the writer's own message is shown on the plan card with Change.
      failures.push({
        rule: 'wordBudget',
        message: cWords > 0
          ? `The sections add up to ${fmtWords(sum)} words, more than 10% off your target of ${fmtWords(target)} words. Change the target on the plan, or ask the AI to resize the sections.`
          : `The sections add up to ${fmtWords(sum)} words, more than 10% off the article's target of ${fmtWords(target)} words. Ask the AI to resize the sections.`,
      });
    }
  }

  return { ok: failures.length === 0, failures };
}

// ─── 2. JSON Patch op whitelist ───────────────────────────────────────

// Path-pattern whitelist. Each pattern matches an exact path or a path with
// a numeric index or a Map key. Patterns use `*` for any single segment.
// We intentionally do NOT allow direct writes to: status, version, contentId,
// workspaceId, contentNumber, parentVersion, approvedAt, approvedBy,
// evidenceVerified, predictedSeoScore, createdAt, updatedAt.
const PATCH_ALLOWED_PATHS = [
  // Strategic
  /^\/targetAudience$/,
  /^\/angle$/,
  /^\/thesis$/,
  /^\/differentiation$/,
  /^\/differentiation\/-$/,                              // append
  /^\/differentiation\/\d+$/,                            // replace/remove element
  /^\/differentiation\/\d+\/(competitorPath|gap|ourMove)$/,

  // Structural
  /^\/sections$/,
  /^\/sections\/-$/,
  /^\/sections\/\d+$/,
  /^\/sections\/\d+\/(id|heading|headingLevel|wordTarget)$/,
  /^\/sections\/\d+\/keyPoints$/,
  /^\/sections\/\d+\/keyPoints\/-$/,
  /^\/sections\/\d+\/keyPoints\/\d+$/,
  /^\/sections\/\d+\/keyPoints\/\d+\/text$/,
  /^\/sections\/\d+\/keyPoints\/\d+\/evidence$/,
  /^\/sections\/\d+\/keyPoints\/\d+\/evidence\/-$/,
  /^\/sections\/\d+\/keyPoints\/\d+\/evidence\/\d+$/,
  /^\/sections\/\d+\/keyPoints\/\d+\/evidence\/\d+\/(path|anchor|anchorsVersion|quote|reason)$/,
  /^\/sections\/\d+\/internalLinks$/,
  /^\/sections\/\d+\/internalLinks\/-$/,
  /^\/sections\/\d+\/internalLinks\/\d+$/,
  /^\/wordBudget$/,
  // B66: the writer's explicit limits (section count, word total).
  /^\/constraints$/,
  /^\/constraints\/(minSections|maxSections|targetWords)$/,

  // Evidence map — keys are section ids, values are arrays of ContextRef
  /^\/evidenceMap$/,
  /^\/evidenceMap\/[A-Za-z0-9_-]+$/,
  /^\/evidenceMap\/[A-Za-z0-9_-]+\/-$/,
  /^\/evidenceMap\/[A-Za-z0-9_-]+\/\d+$/,
  /^\/evidenceMap\/[A-Za-z0-9_-]+\/\d+\/(path|anchor|anchorsVersion|quote|reason)$/,

  // Sources
  /^\/sources$/,
  /^\/sources\/-$/,
  /^\/sources\/\d+$/,
  /^\/sources\/\d+\/(url|title|snippet|stance|addedAt)$/,

  // Deliberation
  /^\/alternatives$/,
  /^\/alternatives\/-$/,
  /^\/alternatives\/\d+$/,
  /^\/alternatives\/\d+\/(label|chosen|reason)$/,
  /^\/alternatives\/\d+\/(pros|cons)$/,
  /^\/alternatives\/\d+\/(pros|cons)\/-$/,
  /^\/alternatives\/\d+\/(pros|cons)\/\d+$/,
  /^\/risks$/,
  /^\/risks\/-$/,
  /^\/risks\/\d+$/,
  /^\/risks\/\d+\/(description|mitigation|severity)$/,
  /^\/openQuestions$/,
  /^\/openQuestions\/-$/,
  /^\/openQuestions\/\d+$/,
  /^\/openQuestions\/\d+\/(id|question|blocking|answer)$/,
];

const PATCH_ALLOWED_OPS = new Set(['add', 'replace', 'remove']);

/**
 * Validate a JSON Patch op array. Rejects unknown ops and unknown paths.
 * Does NOT apply the patch — apply happens in the controller after validation.
 *
 * @param {Array<{op: string, path: string, value?: any}>} ops
 * @returns {{ok: boolean, failures: Array<{op: object, message: string}>}}
 */
function validateOps(ops) {
  if (!Array.isArray(ops)) {
    return { ok: false, failures: [{ op: null, message: 'ops must be an array' }] };
  }
  const failures = [];
  for (const op of ops) {
    if (!op || typeof op !== 'object') {
      failures.push({ op, message: 'op must be an object' });
      continue;
    }
    if (!PATCH_ALLOWED_OPS.has(op.op)) {
      failures.push({ op, message: `op.op "${op.op}" is not allowed (use add/replace/remove)` });
      continue;
    }
    if (typeof op.path !== 'string' || !op.path.startsWith('/')) {
      failures.push({ op, message: 'op.path must be a string starting with "/"' });
      continue;
    }
    const pathAllowed = PATCH_ALLOWED_PATHS.some((re) => re.test(op.path));
    if (!pathAllowed) {
      failures.push({ op, message: `op.path "${op.path}" is not in the writable whitelist` });
      continue;
    }
    if ((op.op === 'add' || op.op === 'replace') && op.value === undefined) {
      failures.push({ op, message: `op "${op.op}" requires a value` });
      continue;
    }
    // QA R5 B100 review round 2: the writer's word target is a whole number
    // from 300 to 10,000 (the content word count rule), or 0 to use the
    // article's own target. The editor's field refuses anything else; this
    // holds for any client of PATCH /plan.
    const target = targetWordsIn(op);
    if (target !== undefined && target !== 0 && !isTargetWordCount(target)) {
      failures.push({ op, message: TARGET_WORDS_RULE });
    }
  }
  return { ok: failures.length === 0, failures };
}

const TARGET_WORDS_RULE = `The article target must be a whole number from ${MIN_TARGET_WORDS} to ${MAX_TARGET_WORDS.toLocaleString('en-US')} words, or 0 to use the article's own target.`;

/** The word target an add/replace op writes, or undefined when it writes none. */
function targetWordsIn(op) {
  if (op.op !== 'add' && op.op !== 'replace') return undefined;
  if (op.path === '/constraints/targetWords') return op.value;
  if (op.path === '/constraints' && op.value && typeof op.value === 'object') return op.value.targetWords;
  return undefined;
}

// ─── 3. Citation matching policy ──────────────────────────────────────

/**
 * Normalize whitespace per v4 spec: collapse runs of whitespace to a single
 * space, then trim. Case-sensitive (no .toLowerCase()).
 */
function normalizeForQuoteMatch(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

/**
 * Drop inline markdown emphasis: bold/italic/strikethrough markers and code
 * backticks. The CFS files are rendered markdown ("- **Title**: ...") and a
 * model quoting them writes what it reads ("Title: ..."). v6 live test: every
 * such quote of /draft/meta.md was refused. An underscore between two letters
 * or digits is part of a word (snake_case), not emphasis, and is kept.
 */
function stripMarkdownEmphasis(s) {
  return String(s || '')
    .replace(/[*~`]+/g, '')
    .replace(/(^|[^\p{L}\p{N}])_+|_+(?=[^\p{L}\p{N}]|$)/gu, '$1');
}

/**
 * The text a quote is matched on, applied to quote and file alike: emphasis
 * dropped, then whitespace normalized. Still case-sensitive.
 */
function quoteMatchText(s) {
  return normalizeForQuoteMatch(stripMarkdownEmphasis(s));
}

/**
 * Match a quote-style citation against a file body.
 * Emphasis-insensitive, whitespace-normalized, case-sensitive, exact
 * substring match.
 *
 * @param {string} quote — the verbatim quote recorded in the citation
 * @param {string} body  — the current file body
 * @returns {boolean}
 */
function matchQuote(quote, body) {
  if (!quote || !body) return false;
  const q = quoteMatchText(quote);
  const b = quoteMatchText(body);
  if (q.length === 0) return false;
  return b.includes(q);
}

/**
 * Match an anchor-style citation against a file's frontmatter.
 * Anchor id must exist AND anchors_version must match.
 *
 * @param {string} anchorId
 * @param {number} citationAnchorsVersion
 * @param {{anchors_version?: number, anchors?: Array<{id: string}>}} fileFrontmatter
 * @returns {boolean}
 */
function matchAnchor(anchorId, citationAnchorsVersion, fileFrontmatter) {
  if (!anchorId || !fileFrontmatter) return false;
  if (fileFrontmatter.anchors_version !== citationAnchorsVersion) return false;
  const anchors = Array.isArray(fileFrontmatter.anchors) ? fileFrontmatter.anchors : [];
  return anchors.some((a) => a && a.id === anchorId);
}

/**
 * Resolve a single ContextRef against a file's frontmatter + body.
 * The ref is valid if EITHER its anchor matches OR its quote matches.
 *
 * @param {{anchor?: string, anchorsVersion?: number, quote?: string}} ref
 * @param {{frontmatter?: object, body?: string}} file
 * @returns {{ok: boolean, reason?: string}}
 */
function resolveRef(ref, file) {
  if (!ref) return { ok: false, reason: 'ref is missing' };
  if (!file) return { ok: false, reason: 'file is missing' };
  const hasAnchor = !!ref.anchor;
  const hasQuote = !!ref.quote;
  if (!hasAnchor && !hasQuote) {
    return { ok: false, reason: 'ref has neither anchor nor quote' };
  }
  if (hasAnchor && matchAnchor(ref.anchor, ref.anchorsVersion, file.frontmatter || {})) {
    return { ok: true };
  }
  if (hasQuote && matchQuote(ref.quote, file.body || '')) {
    return { ok: true };
  }
  return { ok: false, reason: 'neither anchor nor quote resolved' };
}

module.exports = {
  validateCompleteness,
  validateOps,
  matchQuote,
  matchAnchor,
  resolveRef,
  normalizeForQuoteMatch,
  quoteMatchText,
  PATCH_ALLOWED_PATHS,
  PATCH_ALLOWED_OPS,
  MIN_EVIDENCE_PER_SECTION,
  MIN_DISTINCT_SOURCES,
  PLAN_ORIGIN_FAST,
  isQuickOutline,
};
