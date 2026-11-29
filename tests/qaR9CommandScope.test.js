'use strict';
/**
 * QA R9 item 5 (N24, N26, B54): command scope as data.
 *   - blocksToMarkdownWithMap: the engine markdown, byte-identical, and where
 *     each block sits in it (newlines inside FAQ answers, code and toggles
 *     counted, the final trim taken off);
 *   - resolveRunScope: a picked section or selection checked against the
 *     saved blocks and sent as verifiable line spans; "whole"; "typed" with
 *     no pick; a part that is gone is SCOPE_STALE;
 *   - the section rule, one fixture in both repos;
 *   - the thread rows: instruction and scope returned to the editor, the
 *     instruction of an older row read from its stored goal;
 *   - COMMAND_SCOPE mirrors the editor's SCOPED_COMMANDS.
 * The agent route's wiring is in agentArticleGate.test.js.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { blocksToMarkdown, blocksToMarkdownWithMap, blockLines } = require('../src/services/blocksToMarkdown');
const commandScope = require('../src/services/commandScope');
const { COMMAND_SCOPE } = require('../src/config/agentBilling');
const { toClientThreadMessage } = require('../src/services/threadService');
const { REFUSAL_REASONS } = require('../src/services/commandRunReply');

const FIXTURE = path.join(__dirname, 'fixtures', 'commandScope', 'sections.json');
const FRONTEND_FIXTURE = path.join(__dirname, '..', '..', 'suparank', 'components', 'editor', '__fixtures__', 'command-scope-sections.json');
const FRONTEND_SCOPE = path.join(__dirname, '..', '..', 'suparank', 'components', 'editor', 'commands', 'commandScope.ts');
const PARITY = path.join(__dirname, 'fixtures', 'serializerParity', 'serializer-parity.json');
const { blocks: FIX_BLOCKS, options: FIX_OPTIONS, sections: FIX_SECTIONS } = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

const ARTICLE = [
  { id: 'h', type: 'h1', text: 'Guide' },
  { id: 'code', type: 'code', codeData: { language: 'js', code: 'const a = 1;\nconst b = 2;' } },
  { id: 'faq', type: 'faq', faqItems: [{ question: 'Q?', answer: 'Line one.\nLine two.' }] },
  { id: 'gaps', type: 'h2', text: 'Competitor gaps' },
  { id: 'gp', type: 'p', text: 'The biggest gap is one missing table.' },
  { id: 'links', type: 'h2', text: 'Links &amp; <b>sources</b>' },
  { id: 'lp1', type: 'p', text: 'Answer engines read guides.' },
  { id: 'lp2', type: 'p', text: 'They cite pages.' },
  { id: 'tog', type: 'toggle', toggleData: { summary: 'More', content: 'Hidden\ntext' } },
  { id: 'tools', type: 'h2', text: 'Tools' },
  { id: 'tp', type: 'p', text: 'Tools text.' },
];

describe('blocksToMarkdownWithMap', () => {
  for (const [name, blocks] of [['parity fixture', JSON.parse(fs.readFileSync(PARITY, 'utf8')).blocks], ['article', ARTICLE], ['scope fixture', FIX_BLOCKS]]) {
    it(`is the serializer's markdown, and maps each block to its lines (${name})`, () => {
      const { markdown, lines, map } = blocksToMarkdownWithMap(blocks);
      assert.equal(markdown, blocksToMarkdown(blocks));
      assert.deepEqual(lines, markdown.split('\n'));
      assert.equal(map.length, blocks.length);
      for (const m of map) {
        const own = blockLines(blocks[m.index]).join('\n');
        if (!own) {
          assert.equal(m.fromLine, m.toLine, `${m.id} emits nothing`);
          continue;
        }
        // The first block's leading white space is trimmed with the markdown.
        const want = m.index === 0 ? own.trimStart() : own;
        assert.equal(lines.slice(m.fromLine, m.toLine).join('\n'), want, `${m.id}`);
      }
    });
  }

  it('takes off the blank lines the trim removes', () => {
    const { map, lines } = blocksToMarkdownWithMap([{ id: 'e', type: 'p', text: '' }, { id: 'x', type: 'h2', text: 'X' }]);
    assert.equal(lines[map[1].fromLine], '## X');
    assert.equal(map[0].fromLine, 0);
  });
});

describe('resolveRunScope', () => {
  const content = { blocks: ARTICLE };

  it('leaves a command without a scope on the whole article, and asks the engine to read a typed one', () => {
    const realWarn = console.warn;
    console.warn = () => {};
    try {
      assert.deepEqual(commandScope.resolveRunScope({ scope: { kind: 'whole' }, content, commandName: 'faq' }),
        { ok: true, engineScope: null, meta: { scopeKind: 'whole', scopeLabel: 'Whole article' }, sessionScope: { kind: 'whole', label: 'Whole article', how: 'default' } });
    } finally {
      console.warn = realWarn;
    }
    assert.deepEqual(commandScope.resolveRunScope({ scope: undefined, content, commandName: '' }),
      { ok: true, engineScope: null, meta: {}, sessionScope: null }, 'a typed message is no command');
    assert.deepEqual(commandScope.resolveRunScope({ scope: undefined, content, commandName: 'grammar' }),
      { ok: true, engineScope: { kind: 'typed', command: 'grammar' }, meta: {}, sessionScope: null });
  });

  it('sends "Whole article" as a pick', () => {
    const r = commandScope.resolveRunScope({ scope: { kind: 'whole' }, content, commandName: 'humanize' });
    assert.deepEqual(r.engineScope, { kind: 'whole', how: 'picked', command: 'humanize' });
    assert.deepEqual(r.meta, { scopeKind: 'whole', scopeLabel: 'Whole article' });
    assert.deepEqual(r.sessionScope, { kind: 'whole', label: 'Whole article', how: 'picked' });
  });

  it('sends a picked section as spans that fit the pushed markdown (after a code block and a two-line FAQ answer)', () => {
    const r = commandScope.resolveRunScope({ scope: { kind: 'section', startBlockId: 'links', endBlockId: 'tog' }, content, commandName: 'external-link' });
    assert.equal(r.ok, true);
    const lines = blocksToMarkdown(ARTICLE).split('\n');
    const [span] = r.engineScope.spans;
    assert.equal(r.engineScope.kind, 'section');
    assert.equal(r.engineScope.heading, '## Links &amp; **sources**');
    assert.equal(span.first, lines[span.fromLine]);
    assert.equal(lines[span.fromLine], '## Links &amp; **sources**');
    assert.equal(lines[span.toLine], '## Tools', 'the section ends before the next H2');
    assert.equal(r.engineScope.label, 'Links & sources');
    assert.equal(r.engineScope.desc, 'the "Links & sources" section');
    assert.deepEqual(r.meta, { scopeKind: 'section', scopeLabel: 'Links & sources', scopeBlockId: 'links' });
    assert.deepEqual(r.sessionScope, { kind: 'section', label: 'Links & sources', how: 'picked' });
  });

  it('recomputes the section end itself', () => {
    const realWarn = console.warn;
    let warned = '';
    console.warn = (m) => { warned = m; };
    try {
      const r = commandScope.resolveRunScope({ scope: { kind: 'section', startBlockId: 'gaps', endBlockId: 'tp' }, content, commandName: 'readability' });
      const lines = blocksToMarkdown(ARTICLE).split('\n');
      assert.equal(lines[r.engineScope.spans[0].toLine], '## Links &amp; **sources**');
    } finally {
      console.warn = realWarn;
    }
    assert.match(warned, /section end differs/);
  });

  it('sends a selection as spans of the blocks, consecutive ones merged', () => {
    const lines = blocksToMarkdown(ARTICLE).split('\n');
    const r = commandScope.resolveRunScope({ scope: { kind: 'selection', blockIds: ['lp2', 'gp', 'lp1'] }, content, commandName: 'grammar' });
    assert.equal(r.engineScope.kind, 'selection');
    assert.equal(r.engineScope.spans.length, 2);
    const [a, b] = r.engineScope.spans;
    assert.equal(lines[a.fromLine], 'The biggest gap is one missing table.');
    assert.equal(lines[b.fromLine], 'Answer engines read guides.');
    assert.equal(lines.slice(b.fromLine, b.toLine).join('\n').trim(), 'Answer engines read guides.\n\nThey cite pages.');
    for (const s of r.engineScope.spans) assert.equal(s.first, lines[s.fromLine]);
    assert.deepEqual(r.meta, { scopeKind: 'selection', scopeLabel: 'Selected text' });
  });

  it('refuses a part that is no longer in the article: 409 SCOPE_STALE', () => {
    for (const scope of [
      { kind: 'section', startBlockId: 'gone' },
      { kind: 'section', startBlockId: 'gp' }, // a paragraph heads no section
      { kind: 'selection', blockIds: ['lp1', 'gone'] },
      { kind: 'selection', blockIds: [] },
    ]) {
      const r = commandScope.resolveRunScope({ scope, content, commandName: 'humanize' });
      assert.equal(r.ok, false, JSON.stringify(scope));
      assert.equal(r.status, 409);
      assert.equal(r.payload.code, 'SCOPE_STALE');
      assert.match(r.payload.error, /^Nothing was changed and you were not charged\./);
      assert.doesNotMatch(r.payload.error, /[—;]/);
    }
  });

  // QA R9 final review ui-duplicate-heading-scope-label: runs on the 1st and
  // the 2nd copy of a repeated heading are labelled apart, as the picker does.
  it('names which copy of a repeated heading a picked section is', () => {
    const dup = { blocks: [
      { id: 'h', type: 'h1', text: 'T' },
      { id: 'a', type: 'h2', text: 'What is GEO?' }, { id: 'p1', type: 'p', text: 'One.' },
      { id: 'b', type: 'h2', text: 'What is GEO?' }, { id: 'p2', type: 'p', text: 'Two.' },
    ] };
    const second = commandScope.resolveRunScope({ scope: { kind: 'section', startBlockId: 'b' }, content: dup, commandName: 'humanize' });
    assert.equal(second.meta.scopeLabel, 'What is GEO? (2nd)');
    assert.deepEqual(second.sessionScope, { kind: 'section', label: 'What is GEO? (2nd)', how: 'picked' });
    assert.equal(second.engineScope.desc, 'the "What is GEO?" section');
    const first = commandScope.resolveRunScope({ scope: { kind: 'section', startBlockId: 'a' }, content: dup, commandName: 'humanize' });
    assert.equal(first.meta.scopeLabel, 'What is GEO? (1st)');
    const long = { blocks: [{ id: 'x', type: 'h2', text: 'L'.repeat(200) }, { id: 'y', type: 'h2', text: 'L'.repeat(200) }] };
    const label = commandScope.resolveRunScope({ scope: { kind: 'section', startBlockId: 'y' }, content: long, commandName: 'humanize' }).meta.scopeLabel;
    assert.ok(label.length <= 160 && label.endsWith(' (2nd)'), 'fits the stored label');
  });

  it('sends the FAQ block as a section with no heading line', () => {
    const r = commandScope.resolveRunScope({ scope: { kind: 'section', startBlockId: 'faq' }, content, commandName: 'humanize' });
    const lines = blocksToMarkdown(ARTICLE).split('\n');
    assert.equal(r.engineScope.heading, undefined);
    assert.equal(r.engineScope.spans[0].first, '<!-- sr:faq -->');
    assert.equal(lines[r.engineScope.spans[0].toLine], '## Competitor gaps');
    assert.equal(r.engineScope.label, 'FAQ');
  });
});

describe('the section rule (one fixture in both repos)', () => {
  it('ends each section where the fixture says', () => {
    for (const [start, end] of Object.entries(FIX_SECTIONS)) {
      const i = FIX_BLOCKS.findIndex((b) => b.id === start);
      const r = commandScope.sectionRange(FIX_BLOCKS, i);
      assert.equal(FIX_BLOCKS[r.end - 1].id, end, start);
    }
  });

  it('lists the headings the picker shows', () => {
    assert.deepEqual(commandScope.headingOptions(FIX_BLOCKS).map(({ index, ...o }) => o), FIX_OPTIONS);
  });

  it('is the same fixture as the editor\'s copy', (t) => {
    if (!fs.existsSync(FRONTEND_FIXTURE)) {
      t.skip('the frontend is not checked out beside the backend');
      return;
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(FRONTEND_FIXTURE, 'utf8')), JSON.parse(fs.readFileSync(FIXTURE, 'utf8')));
  });
});

describe('COMMAND_SCOPE', () => {
  it('is the scoped commands, never /faq or the removed ones', () => {
    assert.deepEqual([...COMMAND_SCOPE].sort(), ['external-link', 'facts', 'grammar', 'humanize', 'readability', 'research', 'writer-tone']);
  });

  it('mirrors the editor\'s SCOPED_COMMANDS', (t) => {
    if (!fs.existsSync(FRONTEND_SCOPE)) {
      t.skip('the frontend is not checked out beside the backend');
      return;
    }
    const src = fs.readFileSync(FRONTEND_SCOPE, 'utf8');
    const m = /SCOPED_COMMANDS[^=]*=\s*new Set\(\[([^\]]*)\]/.exec(src);
    assert.ok(m, 'SCOPED_COMMANDS literal not found');
    const fe = [...m[1].matchAll(/"([a-z-]+)"/g)].map((x) => x[1]).sort();
    assert.deepEqual(fe, [...COMMAND_SCOPE].sort());
  });
});

describe('thread rows', () => {
  it('returns the instruction and the scope, never the heading block id', () => {
    const m = toClientThreadMessage({
      seq: 1, kind: 'user', text: 'TASK...\n\nUser instruction: Only the Pricing section', displayText: '/humanize',
      meta: { channel: 'agent', commandName: 'humanize', origin: 'command', instruction: 'Only the Pricing section', scopeKind: 'section', scopeLabel: 'Pricing', scopeBlockId: 'b-1', runId: 'r1' },
    });
    assert.equal(m.text, '/humanize');
    assert.equal(m.meta.instruction, 'Only the Pricing section');
    assert.equal(m.meta.scopeKind, 'section');
    assert.equal(m.meta.scopeLabel, 'Pricing');
    assert.equal(m.meta.scopeBlockId, undefined);
  });

  it('reads an older row\'s instruction from its stored goal, and leaves its scope unknown', () => {
    const goal = `TASK: rewrite.\n\nEDITOR SELECTION (the passages the writer selected in the editor; rewrite only these):\nText with\n\nUser instruction: inside\nEND OF EDITOR SELECTION\n\nUser instruction:   Make it   warmer `;
    const m = toClientThreadMessage({ seq: 1, kind: 'user', text: goal, displayText: '/humanize', meta: { channel: 'agent', commandName: 'humanize', origin: 'command' } });
    assert.equal(m.meta.instruction, 'Make it warmer');
    assert.equal(m.meta.scopeKind, undefined);
    // A removed command's row keeps its line too (item 7 history).
    const old = toClientThreadMessage({ seq: 2, kind: 'user', text: 'Refresh it.\n\nUser instruction: only the stats', displayText: '/refresh', meta: { channel: 'agent', commandName: 'refresh' } });
    assert.equal(old.meta.instruction, 'only the stats');
    // No instruction typed, or one only inside the selection: none.
    assert.equal(commandScope.legacyInstruction('EDITOR SELECTION (the passages the writer selected in the editor; rewrite only these):\nA\n\nUser instruction: x\nEND OF EDITOR SELECTION'), '');
    assert.equal(commandScope.legacyInstruction('TASK'), '');
    assert.equal(commandScope.legacyInstruction(`T\n\nUser instruction: ${'a'.repeat(2500)}`).length, 2000);
  });

  it('does not derive an instruction for a typed chat row', () => {
    const m = toClientThreadMessage({ seq: 1, kind: 'user', text: 'Hi\n\nUser instruction: no', displayText: '', meta: { channel: 'chat', origin: 'typed' } });
    assert.equal(m.meta.instruction, undefined);
  });

  it('stores an engine-read scope only in its known shape', () => {
    assert.deepEqual(commandScope.rowScopeOf({ kind: 'section', label: 'Pricing', how: 'typed' }), { scopeKind: 'section', scopeLabel: 'Pricing' });
    assert.equal(commandScope.rowScopeOf({ kind: 'typed', label: 'x' }), null);
    assert.equal(commandScope.rowScopeOf({ kind: 'section', label: '' }), null);
    assert.equal(commandScope.rowScopeOf(null), null);
  });

  it('clips what it stores to the schema limits', () => {
    assert.equal(commandScope.storedInstruction({ instruction: ` ${'w '.repeat(1500)}` }).length, 2000);
    assert.equal(commandScope.storedInstruction({}), '');
  });
});

describe('copy', () => {
  it('words a change outside the chosen part', () => {
    assert.equal(REFUSAL_REASONS.scope_outside, 'Each change had to stay inside the part of the article you chose, and the AI tried to change text outside it.');
  });
});
