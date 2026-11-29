/**
 * QA R9 5 (N24, N26, B54): the scope of a slash command, as data.
 *
 * The editor's "Apply to" picker sends what the writer chose with the run
 * (body.scope): the whole article, the selected blocks, or a section by its
 * heading block. It is checked here against the SAVED blocks (the document the
 * engine is about to get) and sent to the engine as line spans of that
 * document, each with its first line so the engine can verify it (a mismatch
 * stops the run there, free). With no pick, the engine reads the scope from
 * the instruction itself (kind "typed", SPEC-R9 G10: no extra HTTP hop).
 *
 * The section rule is the editor's (components/editor/commands/commandScope.ts,
 * pinned by the shared fixture tests/fixtures/commandScope/sections.json): a
 * heading block of level L (an H2, an H3, or the editor FAQ block as an H2)
 * runs to the block before the next heading of level L or higher, or the next
 * FAQ block when L >= 2, or the end. The FAQ block is its own section. A
 * heading with nothing under it right above the FAQ block (the article's own
 * "Frequently Asked Questions" H2) takes the FAQ block in.
 *
 * Scope is never a price input (classifyAgentRun is unchanged).
 */
const { blocksToMarkdownWithMap } = require('./blocksToMarkdown');
const { COMMAND_SCOPE } = require('../config/agentBilling');

const MAX_INSTRUCTION = 2000;
const MAX_LABEL = 160;
const MAX_SELECTED_BLOCKS = 500;

const SCOPE_STALE_SECTION = 'Nothing was changed and you were not charged. The section you picked is no longer in the article. Pick it again in “Apply to”.';
const SCOPE_STALE_SELECTION = 'Nothing was changed and you were not charged. The text you selected is no longer in the article. Select it again, then run the command again.';

const REFS = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'" };

/** A heading block's text as the editor shows it: tags dropped, basic references decoded. */
function headingText(block) {
  if (!block) return '';
  if (block.type === 'faq') return 'FAQ';
  return String(block.text || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/gi, (_m, n) => REFS[n.toLowerCase()])
    .replace(/\s+/g, ' ')
    .trim();
}

/** The level a block heads a section at (2 for the FAQ block), 0 for none. */
function headingLevel(block) {
  if (!block) return 0;
  if (block.type === 'faq') return Array.isArray(block.faqItems) && block.faqItems.length > 0 ? 2 : 0;
  const m = /^h([1-6])$/.exec(block.type || '');
  if (!m) return 0;
  return headingText(block) ? Number(m[1]) : 0;
}

/** Whether the "Apply to" list offers the block: an H2 or H3 with text, or the FAQ block. */
function isListedHeading(block) {
  const level = headingLevel(block);
  return level === 2 || level === 3;
}

/**
 * The section of the heading at blocks[i]: [i, end) as block indexes.
 * @returns {{start: number, end: number}}
 */
function sectionRange(blocks, i) {
  const level = headingLevel(blocks[i]);
  if (blocks[i] && blocks[i].type === 'faq') return { start: i, end: i + 1 };
  let end = blocks.length;
  for (let j = i + 1; j < blocks.length; j++) {
    const l = headingLevel(blocks[j]); // the FAQ block reads as an H2
    if (l > 0 && l <= level) { end = j; break; }
  }
  // A heading with nothing under it right above the FAQ block heads it.
  if (end === i + 1 && blocks[end] && blocks[end].type === 'faq' && headingLevel(blocks[end]) > 0) end = i + 2;
  return { start: i, end };
}

/** The "Apply to" list: listed headings in order, with position and duplicate counts. */
function headingOptions(blocks) {
  const out = [];
  const seen = new Map();
  (Array.isArray(blocks) ? blocks : []).forEach((b, index) => {
    if (!isListedHeading(b)) return;
    // The FAQ block a heading above it already covers is no entry of its own.
    if (b.type === 'faq' && index > 0 && out.length && out[out.length - 1].index === index - 1
      && sectionRange(blocks, index - 1).end === index + 1) return;
    const text = headingText(b);
    const key = text.toLowerCase();
    seen.set(key, (seen.get(key) || 0) + 1);
    out.push({ blockId: b.id != null ? String(b.id) : '', index, text, level: headingLevel(b), position: out.length + 1, nth: seen.get(key) });
  });
  return out.map((o) => ({ ...o, dupCount: seen.get(o.text.toLowerCase()) }));
}

// The editor's ordinal() (commandScope.ts).
const ORDINALS = ['1st', '2nd', '3rd'];

function clip(s, n) {
  const t = typeof s === 'string' ? s.trim() : '';
  if (t.length <= n) return t;
  let out = t.slice(0, n);
  if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1);
  return out;
}

/**
 * The writer's instruction, as stored on the run's user row (<= 2000).
 * @param {object} body
 */
function storedInstruction(body) {
  return clip(body && typeof body.instruction === 'string' ? body.instruction.replace(/\s+/g, ' ') : '', MAX_INSTRUCTION);
}

function stale(kind) {
  return {
    ok: false, status: 409,
    payload: { code: 'SCOPE_STALE', error: kind === 'selection' ? SCOPE_STALE_SELECTION : SCOPE_STALE_SECTION },
  };
}

/**
 * The run's scope from the request, checked against content.blocks.
 *
 * @returns {{ok: true, engineScope: object|null, meta: object, sessionScope: object|null}
 *         | {ok: false, status: number, payload: {code: string, error: string}}}
 *   engineScope: the agent payload's `scope` (null: none, a command without a
 *   scope). meta: the user row's scopeKind / scopeLabel / scopeBlockId (empty
 *   for a typed scope, which the engine reports later). sessionScope: what
 *   session_init tells the editor ({kind, label, how}).
 */
function resolveRunScope({ scope, content, commandName }) {
  const name = typeof commandName === 'string' ? commandName : '';
  if (!name) return { ok: true, engineScope: null, meta: {}, sessionScope: null }; // not a command run
  if (!COMMAND_SCOPE.has(name)) {
    // /faq and the other commands without a scope work on the whole article,
    // and their bubble says so ("/faq · Whole article").
    if (scope != null) console.warn(`[agent] scope ignored for /${name.slice(0, 40)} (not a scoped command)`);
    return {
      ok: true, engineScope: null,
      meta: { scopeKind: 'whole', scopeLabel: 'Whole article' },
      sessionScope: { kind: 'whole', label: 'Whole article', how: 'default' },
    };
  }
  const blocks = Array.isArray(content && content.blocks) ? content.blocks : [];
  const kind = scope && typeof scope === 'object' ? scope.kind : undefined;
  if (kind === undefined || kind === null) {
    return { ok: true, engineScope: { kind: 'typed', command: name }, meta: {}, sessionScope: null };
  }
  if (kind === 'whole') {
    return {
      ok: true,
      engineScope: { kind: 'whole', how: 'picked', command: name },
      meta: { scopeKind: 'whole', scopeLabel: 'Whole article' },
      sessionScope: { kind: 'whole', label: 'Whole article', how: 'picked' },
    };
  }
  const { lines, map } = blocksToMarkdownWithMap(blocks);
  if (kind === 'section') {
    const idx = blocks.findIndex((b) => b && b.id != null && String(b.id) === String(scope.startBlockId));
    if (idx < 0 || !isListedHeading(blocks[idx])) return stale('section');
    const { end } = sectionRange(blocks, idx);
    const endBlock = blocks[end - 1];
    if (scope.endBlockId != null && endBlock && String(endBlock.id) !== String(scope.endBlockId)) {
      console.warn(`[agent] scope section end differs from the editor's (editor=${String(scope.endBlockId).slice(0, 40)} server=${String(endBlock.id).slice(0, 40)}); the server's is used`);
    }
    const fromLine = map[idx].fromLine;
    const toLine = end < blocks.length ? map[end].fromLine : lines.length;
    if (toLine <= fromLine) return stale('section');
    const plain = clip(headingText(blocks[idx]), MAX_LABEL) || 'Section';
    // QA R9 final review ui-duplicate-heading-scope-label: a heading the
    // article has more than once says which one ("What is GEO? (2nd)"), as the
    // editor's picker does, so runs on different copies do not look the same.
    const opt = headingOptions(blocks).find((o) => o.index === idx);
    const which = opt && opt.dupCount > 1 ? ` (${ORDINALS[opt.nth - 1] || `${opt.nth}th`})` : '';
    const label = which ? `${clip(plain, MAX_LABEL - which.length)}${which}` : plain;
    const heading = blocks[idx].type === 'faq' ? '' : lines[fromLine];
    return {
      ok: true,
      engineScope: {
        kind: 'section', how: 'picked', command: name, label, desc: `the "${plain}" section`,
        ...(heading ? { heading } : {}),
        spans: [{ fromLine, toLine, first: lines[fromLine] }],
      },
      meta: { scopeKind: 'section', scopeLabel: label, scopeBlockId: clip(String(blocks[idx].id), 200) },
      sessionScope: { kind: 'section', label, how: 'picked' },
    };
  }
  if (kind === 'selection') {
    const ids = Array.isArray(scope.blockIds) ? scope.blockIds.slice(0, MAX_SELECTED_BLOCKS).map(String) : [];
    if (!ids.length) return stale('selection');
    const at = new Map(blocks.map((b, i) => [b && b.id != null ? String(b.id) : `#${i}`, i]));
    const idxs = [];
    for (const id of ids) {
      if (!at.has(id)) return stale('selection');
      idxs.push(at.get(id));
    }
    idxs.sort((a, b) => a - b);
    const spans = [];
    for (const i of idxs) {
      const { fromLine, toLine } = map[i];
      if (toLine <= fromLine) continue; // a block that emits nothing
      // The block and the blank line after it, so an addition right after it
      // is inside; consecutive blocks become one span.
      const to = Math.min(lines.length, toLine + 1);
      const last = spans[spans.length - 1];
      if (last && fromLine <= last.toLine) last.toLine = Math.max(last.toLine, to);
      else spans.push({ fromLine, toLine: to });
    }
    if (!spans.length) return stale('selection');
    return {
      ok: true,
      engineScope: {
        kind: 'selection', how: 'picked', command: name, label: 'Selected text', desc: 'the text you selected',
        spans: spans.map((s) => ({ ...s, first: lines[s.fromLine] })),
      },
      meta: { scopeKind: 'selection', scopeLabel: 'Selected text' },
      sessionScope: { kind: 'selection', label: 'Selected text', how: 'picked' },
    };
  }
  console.warn(`[agent] unknown scope kind ${JSON.stringify(String(kind).slice(0, 20))} ignored`);
  return { ok: true, engineScope: { kind: 'typed', command: name }, meta: {}, sessionScope: null };
}

/**
 * The engine's run_scope event as the user row stores it, or null.
 * @param {unknown} scope
 */
function rowScopeOf(scope) {
  if (!scope || typeof scope !== 'object') return null;
  const kind = ['whole', 'section', 'selection'].includes(scope.kind) ? scope.kind : '';
  const label = clip(typeof scope.label === 'string' ? scope.label : '', MAX_LABEL);
  if (!kind || !label) return null;
  return { scopeKind: kind, scopeLabel: label };
}

// The goal's selection markers (commandGoal.ts SELECTION_START / SELECTION_END).
const SELECTION_START = 'EDITOR SELECTION (the passages the writer selected in the editor; rewrite only these):';
const SELECTION_END = 'END OF EDITOR SELECTION';
const INSTRUCTION_MARK = '\n\nUser instruction: ';

/**
 * A legacy command row's instruction, from its stored goal: the text after the
 * last "User instruction:" that is not inside the selection block,
 * whitespace collapsed, <= 2000. '' when it has none.
 * @param {string} text
 */
function legacyInstruction(text) {
  const s = typeof text === 'string' ? text : '';
  const at = s.lastIndexOf(INSTRUCTION_MARK);
  if (at < 0) return '';
  const selFrom = s.indexOf(SELECTION_START);
  if (selFrom >= 0) {
    const selEnd = s.indexOf(`\n${SELECTION_END}`, selFrom);
    if (at > selFrom && (selEnd < 0 || at < selEnd)) return '';
  }
  return clip(s.slice(at + INSTRUCTION_MARK.length).replace(/\s+/g, ' '), MAX_INSTRUCTION);
}

module.exports = {
  resolveRunScope,
  sectionRange,
  headingOptions,
  headingText,
  headingLevel,
  storedInstruction,
  rowScopeOf,
  legacyInstruction,
  SCOPE_STALE_SECTION,
  SCOPE_STALE_SELECTION,
  MAX_INSTRUCTION,
  MAX_LABEL,
};
