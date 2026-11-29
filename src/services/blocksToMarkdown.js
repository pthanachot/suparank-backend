/**
 * Convert editor Block[] to markdown string.
 * Ported from frontend utils.ts — must stay in sync.
 *
 * Used by the AI integration layer to send document content
 * to the Writing Engine in markdown format.
 */

/**
 * Convert inline HTML to markdown.
 * Handles: links, bold, italic, underline, strikethrough, inline code, line
 * breaks.
 *
 * The same rules, in the same order, as the frontend's htmlInlineToMd
 * (components/editor/utils.ts); the serializer-parity fixture pins the two.
 * The frontend decodes entities at the very end because its form is only
 * compared and shown; this one is what the engine reads, so character
 * references stay as stored ("Fish &amp; Chips", "&lt;h2&gt;") and the
 * frontend parser keeps them on the way back.
 *
 * Inline code used to be stripped here (no rule), so every AI run sent the
 * engine "Run npm install" for "Run <code>npm install</code>", and the editor
 * saw each such paragraph as edited and dropped its code formatting.
 *
 * `opts.audience === 'export'` (the data export's .md, a file a person
 * reads): a code span shows its text, since a markdown renderer does not
 * decode references inside one and "&lt;title&gt;" would show as written.
 * Outside code spans the references stay; a renderer decodes them.
 * @param {string} html
 * @param {{audience?: 'engine'|'export'}} [opts]
 * @returns {string}
 */
function htmlInlineToMd(html, opts) {
  if (!html) return '';
  const forExport = !!(opts && opts.audience === 'export');
  const held = [];
  let s = forExport ? String(html).replace(/[\x01\x02]/g, '') : html;
  s = s.replace(/<span[^>]*>(.*?)<\/span>/gi, '$1');
  s = s.replace(/<br\s*\/?>/gi, ' ');
  s = s.replace(/<(strong|b)>(.*?)<\/\1>/gi, '**$2**');
  s = s.replace(/<(em|i)>(.*?)<\/\1>/gi, '*$2*');
  s = s.replace(/<u>(.*?)<\/u>/gi, '$1');
  s = s.replace(/<(strike|s|del)>(.*?)<\/\1>/gi, '~~$2~~');
  s = s.replace(/<code>(.*?)<\/code>/gi, forExport ? (_m, code) => `\x01${held.push(exportCodeSpan(code)) - 1}\x02` : '`$1`');
  s = s.replace(/<a\s[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, '[$2]($1)');
  s = s.replace(/<[^>]*>/g, '');
  return forExport ? s.replace(/\x01(\d+)\x02/g, (_m, n) => held[Number(n)]) : s;
}

const BASIC_REFS = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"' };

/**
 * A code span for the export audience: its text (tags dropped, the five basic
 * references decoded in one pass) in a backtick fence longer than any run
 * inside it, padded when it starts or ends with a backtick.
 * @param {string} code
 * @returns {string}
 */
function exportCodeSpan(code) {
  const t = String(code).replace(/<[^>]*>/g, '').replace(/&(nbsp|amp|lt|gt|quot);/gi, (_m, n) => BASIC_REFS[n.toLowerCase()]);
  let max = 0;
  let run = 0;
  for (const ch of t) {
    run = ch === '`' ? run + 1 : 0;
    if (run > max) max = run;
  }
  const fence = '`'.repeat(max + 1);
  const pad = /^`|`$/.test(t) ? ' ' : '';
  return `${fence}${pad}${t}${pad}${fence}`;
}

/**
 * Strip all HTML tags from text.
 * @param {string} html
 * @returns {string}
 */
function stripHtml(html) {
  if (!html) return '';
  return html.replace(/<[^>]*>/g, '');
}

/**
 * QA B26: the markdown task marker for a checklist item ("[ ] " / "[x] "),
 * or "" for an ordinary bullet. A checklist item is an `li` whose `checked`
 * is a boolean.
 * @param {{type?: string, checked?: boolean}} b
 * @returns {string}
 */
function taskMarker(b) {
  if (!b || b.type !== 'li' || typeof b.checked !== 'boolean') return '';
  return b.checked ? '[x] ' : '[ ] ';
}

/** GFM task marker at the start of a bullet's text ("[ ]", "[x]", "[X]"). */
const TASK_MARKER_RE = /^\[( |x|X)\](?:[ \t]+[\s\S]*)?$/;

/**
 * QA B26: a PLAIN bullet whose markdown text starts with a task marker gets a
 * backslash so parsers keep it a plain bullet (bullets like that predate
 * checklists). Mirror of the frontend's escapeLiteralTaskMarker.
 * @param {string} mdText
 * @returns {string}
 */
function escapeLiteralTaskMarker(mdText) {
  return TASK_MARKER_RE.test(mdText) ? '\\' + mdText : mdText;
}

/**
 * A PARAGRAPH whose text starts with "* " or "+ " is written "\* " / "\+ " so
 * the parsers (which read "* item" and "+ item" as bullets) keep it a
 * paragraph. Mirror of the frontend's escapeBulletStart.
 * @param {string} md
 * @returns {string}
 */
function escapeBulletStart(md) {
  // Reviewer fix: "- " and "1. " too (a paragraph "- dash" came back as a
  // bullet, "1. numbered" as a numbered item). Backslashes already in front of
  // the marker are doubled, so a typed "\* literal" keeps its backslash: the
  // parsers treat an ODD run of backslashes as "literal marker" and halve it.
  const s = String(md);
  const ul = /^(\\*)[-*+](?=[ \t])/.exec(s);
  if (ul) return ul[1] + ul[1] + '\\' + s.slice(ul[1].length);
  const ol = /^(\d+)(\\*)\.(?=[ \t])/.exec(s);
  if (ol) return ol[1] + ol[2] + ol[2] + '\\' + s.slice(ol[1].length + ol[2].length);
  return s;
}

/**
 * Escape double quotes for safe embedding in an HTML attribute.
 * @param {string} s
 * @returns {string}
 */
function escapeAttr(s) {
  return String(s).replace(/"/g, '&quot;');
}

/**
 * Convert an array of editor blocks to a markdown string.
 * Handles: headings, paragraphs, lists, quotes, images, FAQ, tables, code, dividers.
 *
 * @param {Array<{id: string, type: string, text: string, src?: string, alt?: string, width?: number, align?: string, faqItems?: Array, tableData?: Object, codeData?: Object}>} blocks
 * @param {{audience?: 'engine'|'export'}} [opts] 'engine' (default) is the wire
 *   form the parity fixture pins; 'export' only changes code spans (see
 *   htmlInlineToMd).
 * @returns {string}
 */
function blocksToMarkdown(blocks, opts) {
  if (!blocks || !Array.isArray(blocks)) return '';

  const lines = [];

  // QA R9 5: one block's lines come from blockLines, so the line map below
  // (blocksToMarkdownWithMap) reads exactly what this emits.
  blocks.forEach((b) => {
    lines.push(...blockLines(b, opts));
    lines.push('');
  });

  return lines.join('\n').trim();
}

/**
 * The entries one block adds to the serializer's line list, without the blank
 * entry that follows every block. An entry may hold "\n" (an FAQ answer, a
 * code block, a toggle's content).
 * @param {object} b
 * @param {{audience?: 'engine'|'export'}} [opts]
 * @returns {string[]}
 */
function blockLines(b, opts) {
  const lines = [];
  {
    const text = htmlInlineToMd(b.text, opts);

    switch (b.type) {
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
        const level = parseInt(b.type[1], 10);
        lines.push('#'.repeat(level) + ' ' + text);
        break;
      }

      case 'li':
        // QA B26: checklist items carry the GFM task marker. Mirror of the
        // frontend serializer; the parity fixture pins it.
        // A plain bullet whose text merely starts with "[ ] " is escaped
        // ("- \[ ] text") so it does not come back as a checklist item.
        lines.push('  '.repeat(b.indent || 0) + '- ' + (taskMarker(b) ? taskMarker(b) + text : escapeLiteralTaskMarker(text)));
        break;

      case 'ol':
        lines.push('  '.repeat(b.indent || 0) + '1. ' + text);
        break;

      case 'quote':
        lines.push('> ' + text);
        break;

      case 'img': {
        const alt = b.alt || '';
        const src = b.src || '';
        // Phase 12: caption as the markdown TITLE — the engine can edit it,
        // and the old separate `*caption*` line (with its stray-paragraph
        // side effects) is retired. Mirror of the frontend serializer; the
        // parity fixture pins the escaping.
        if (b.caption) {
          const title = String(b.caption).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\s*\n\s*/g, ' ');
          lines.push(`![${alt}](${src} "${title}")`);
        } else {
          lines.push(`![${alt}](${src})`);
        }
        break;
      }

      case 'divider':
        lines.push('---');
        break;

      case 'faq':
        if (b.faqItems && b.faqItems.length > 0) {
          // Phase 11: the anchor announces "an faq block starts here" — the
          // frontend rebuild keys on it (creation from scratch becomes
          // possible; hand-written "## FAQ" sections stay untouched). Mirror
          // of the frontend's engine audience; the parity fixture pins it.
          lines.push('<!-- sr:faq -->');
          lines.push('');
          lines.push('## FAQ');
          lines.push('');
          b.faqItems.forEach((item) => {
            lines.push('### ' + (item.question || ''));
            lines.push('');
            lines.push(item.answer || '');
            lines.push('');
          });
          // Phase 11 (review fix): the terminator bounds the section — the
          // frontend parser's last answer would otherwise absorb whatever
          // follows the faq. Mirror of the frontend's engine audience.
          lines.push('<!-- sr:/faq -->');
        }
        break;

      case 'table':
        if (b.tableData) {
          const { headers, rows, columnAligns } = b.tableData;
          if (headers && headers.length > 0) {
            // Phase 12: pipe-escaped cells + per-column alignment in the
            // separator row. Mirror of the frontend serializer. The ` | `
            // padding in the joins is LOAD-BEARING (see the frontend's
            // comment): it guarantees delimiters are space-preceded, which is
            // what keeps a trailing-backslash cell from swallowing its
            // delimiter under the frontend's escape-aware split.
            const cell = (c) => String(c == null ? '' : c).replace(/\|/g, '\\|');
            const sep = (idx) => {
              const a = columnAligns && columnAligns[idx];
              return a === 'center' ? ':---:' : a === 'right' ? '---:' : a === 'left' ? ':---' : '---';
            };
            lines.push('| ' + headers.map(cell).join(' | ') + ' |');
            lines.push('| ' + headers.map((_, idx) => sep(idx)).join(' | ') + ' |');
            if (rows) {
              rows.forEach((row) => {
                // Guard null/non-array rows — Mongoose can persist a null slot in
                // a [[String]] array, which would otherwise throw on .join.
                lines.push('| ' + (Array.isArray(row) ? row : []).map(cell).join(' | ') + ' |');
              });
            }
          }
        }
        break;

      case 'code':
        if (b.codeData) {
          lines.push('```' + (b.codeData.language || ''));
          lines.push(b.codeData.code || '');
          lines.push('```');
        }
        break;

      case 'toc':
        // Phase 10 (CHANGE-PERCEPTION plan): a position-carrying anchor token
        // the model preserves verbatim / moves / omits-to-delete, so a rewrite
        // keeps the TOC where the author put it. This is the ENGINE-audience
        // form ONLY — this serializer never produces user-facing markdown.
        // MUST stay byte-identical with the frontend's engine audience
        // (components/editor/utils.ts) — the serializer-parity fixture in both
        // repos pins it.
        lines.push('<!-- sr:toc -->');
        break;

      case 'cta':
        // Phase 10: full payload in the anchor JSON so the engine can move,
        // edit or delete the block like any other line. ">" is emitted as its
        // unicode escape so no payload can close the comment early. Mirror of
        // the frontend's engine audience — see the toc note above.
        if (b.ctaData) {
          lines.push(`<!-- sr:cta ${JSON.stringify(b.ctaData).replace(/>/g, '\\u003e')} -->`);
        }
        break;

      case 'toggle':
        // Serialized as a raw-HTML <details> block so the content survives
        // the engine round-trip (the editor reconstructs it on apply —
        // reconstructStructuredBlocks in the frontend). Dropping it here
        // destroyed toggle blocks on every agent run.
        if (b.toggleData) {
          lines.push('<details>');
          lines.push(`<summary>${b.toggleData.summary || 'Toggle'}</summary>`);
          lines.push('');
          lines.push(b.toggleData.content || '');
          lines.push('');
          lines.push('</details>');
        }
        break;

      case 'embed':
        // Serialized as a raw-HTML iframe carrying the original url +
        // embed type in data attributes so the editor can reconstruct the
        // embed block after the engine round-trip.
        if (b.embedData && b.embedData.url) {
          const src = escapeAttr(b.embedData.embedUrl || b.embedData.url);
          const type = escapeAttr(b.embedData.embedType || 'generic');
          const url = escapeAttr(b.embedData.url);
          lines.push(`<iframe src="${src}" data-embed-type="${type}" data-url="${url}"></iframe>`);
        }
        break;

      default:
        // paragraph or unknown — output as plain text
        lines.push(escapeBulletStart(text));
        break;
    }
  }
  return lines;
}

/**
 * QA R9 5: the engine markdown of blocks (byte-identical to blocksToMarkdown)
 * and where each block sits in it: 0-based, half-open line ranges of
 * `markdown.split('\n')`. "\n" inside an entry is counted (an FAQ answer, a
 * code block, a toggle), and the lines the final trim() removes are taken off.
 * A block that emits nothing has fromLine === toLine.
 * @param {Array<object>} blocks
 * @returns {{markdown: string, lines: string[], map: Array<{id: string, index: number, type: string, fromLine: number, toLine: number}>}}
 */
function blocksToMarkdownWithMap(blocks) {
  if (!blocks || !Array.isArray(blocks)) return { markdown: '', lines: [''], map: [] };
  const entries = [];
  const raw = [];
  blocks.forEach((b, index) => {
    const bl = blockLines(b);
    raw.push({ id: b && b.id != null ? String(b.id) : '', index, type: b && b.type, start: entries.length, count: bl.length });
    entries.push(...bl);
    entries.push('');
  });
  // Line of each entry: one line per entry plus the "\n" it holds.
  const lineOf = new Array(entries.length + 1);
  lineOf[0] = 0;
  for (let k = 0; k < entries.length; k++) {
    lineOf[k + 1] = lineOf[k] + 1 + (String(entries[k]).match(/\n/g) || []).length;
  }
  const joined = entries.join('\n');
  const markdown = joined.trim();
  const lead = joined.length - joined.trimStart().length;
  const dropped = (joined.slice(0, lead).match(/\n/g) || []).length;
  const lines = markdown.split('\n');
  const clamp = (n) => Math.max(0, Math.min(lines.length, n - dropped));
  // A block ends where its trailing blank entry starts.
  const map = raw.map((r) => ({
    id: r.id, index: r.index, type: r.type,
    fromLine: clamp(lineOf[r.start]),
    toLine: clamp(lineOf[r.start + r.count]),
  }));
  return { markdown, lines, map };
}

module.exports = { blocksToMarkdown, blocksToMarkdownWithMap, blockLines, htmlInlineToMd, stripHtml, taskMarker, escapeLiteralTaskMarker, escapeBulletStart, TASK_MARKER_RE };
