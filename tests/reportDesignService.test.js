/**
 * Report Builder: the design sanitizer (reportDesignService.sanitizeDoc),
 * pure, no DB.
 *
 * sanitizeDoc must mirror the frontend normalizeDoc
 * (suparank/components/report-builder/spec.ts) rule for rule. The parity
 * contract is tests/fixtures/reportDesignParity.json: the frontend tests
 * assert normalizeDoc(input) deep-equals `expected`, and this file asserts
 * sanitizeDoc does too. The fixture has a byte-identical copy at
 * suparank/components/report-builder/__fixtures__/reportDesignParity.json.
 *
 * Regenerate `expected` after an intentional rule change (both sides!):
 *   UPDATE_PARITY_FIXTURE=1 node --test tests/reportDesignService.test.js
 * then copy the file to the frontend path above.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const svc = require('../src/services/reportDesignService');

const SPEC = require('../src/config/reportWidgetSpec.json');
const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'reportDesignParity.json');
// Backend and frontend repos are siblings (<root>/backend, <root>/suparank).
const FE_BUILDER_DIR = path.join(__dirname, '..', '..', 'suparank', 'components', 'report-builder');
const FE_FIXTURE_PATH = path.join(FE_BUILDER_DIR, '__fixtures__', 'reportDesignParity.json');
const FE_SPEC_PATH = path.join(FE_BUILDER_DIR, 'widgetSpec.json');

/** A one-page doc holding the given blocks. */
const docWith = (blocks, extra = {}) => ({ format: 'a4-portrait', pages: [{ id: 'p', blocks }], ...extra });
/** Sanitized props of the first block of a one-block doc. */
const propsOf = (type, props) => svc.sanitizeDoc(docWith([{ id: 'b', type, props }])).pages[0].blocks[0].props;
/** Defaults straight from the spec. */
const defaultsOf = (type) =>
  Object.fromEntries(Object.entries(SPEC.widgets[type].props).map(([k, p]) => [k, p.default]));

// ─── Parity fixture ──────────────────────────────────────────────

describe('parity fixture (frontend normalizeDoc contract)', () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

  if (process.env.UPDATE_PARITY_FIXTURE === '1') {
    const cases = fixture.cases.map((c) => ({ name: c.name, input: c.input, expected: svc.sanitizeDoc(c.input) }));
    const text = `{\n  "cases": [\n${cases.map((c) => `    ${JSON.stringify(c)}`).join(',\n')}\n  ]\n}\n`;
    fs.writeFileSync(FIXTURE_PATH, text);
    fixture.cases = cases;
  }

  it('has at least 30 named cases', () => {
    assert.ok(Array.isArray(fixture.cases));
    assert.ok(fixture.cases.length >= 30, `only ${fixture.cases.length} cases`);
    const names = new Set(fixture.cases.map((c) => c.name));
    assert.equal(names.size, fixture.cases.length, 'case names are unique');
    for (const c of fixture.cases) {
      assert.equal(typeof c.name, 'string');
      assert.ok('input' in c && 'expected' in c, c.name);
    }
  });

  it('sanitizeDoc(input) deep-equals expected, with the same JSON text, for every case', () => {
    for (const c of fixture.cases) {
      const got = svc.sanitizeDoc(c.input);
      assert.deepStrictEqual(got, c.expected, c.name);
      assert.equal(JSON.stringify(got), JSON.stringify(c.expected), `${c.name}: key order`);
    }
  });

  it('is idempotent on every expected output', () => {
    for (const c of fixture.cases) {
      assert.deepStrictEqual(svc.sanitizeDoc(c.expected), c.expected, c.name);
    }
  });

  it('covers every format and every widget type', () => {
    const formats = new Set(fixture.cases.map((c) => c.expected.format));
    for (const f of Object.keys(SPEC.formats)) assert.ok(formats.has(f), `no case renders format ${f}`);
    const types = new Set();
    for (const c of fixture.cases) for (const p of c.expected.pages) for (const b of p.blocks) types.add(b.type);
    for (const t of Object.keys(SPEC.widgets)) assert.ok(types.has(t), `no case keeps widget ${t}`);
  });

  it('the frontend copy is byte-identical (when the frontend repo is next to this one)', { skip: !fs.existsSync(FE_FIXTURE_PATH) }, () => {
    assert.ok(fs.readFileSync(FIXTURE_PATH).equals(fs.readFileSync(FE_FIXTURE_PATH)), 'copy the fixture to the frontend');
  });

  it('the widget spec is byte-identical to the frontend widgetSpec.json (when present)', { skip: !fs.existsSync(FE_SPEC_PATH) }, () => {
    const be = fs.readFileSync(path.join(__dirname, '..', 'src', 'config', 'reportWidgetSpec.json'));
    assert.ok(be.equals(fs.readFileSync(FE_SPEC_PATH)), 'reportWidgetSpec.json drifted from the frontend');
  });
});

// ─── Top level ───────────────────────────────────────────────────

describe('sanitizeDoc top level', () => {
  const EMPTY = {
    schemaVersion: 1,
    format: 'a4-portrait',
    theme: { accent: null, font: 'geist' },
    pages: [{ id: 'p1', name: '', background: 'white', blocks: [] }],
  };

  it('turns every non-object into the empty doc', () => {
    for (const input of [undefined, null, 0, 1, NaN, '', 'doc', true, false, [], [{}], () => {}, Symbol('x')]) {
      assert.deepStrictEqual(svc.sanitizeDoc(input), EMPTY, String(typeof input));
    }
    assert.deepStrictEqual(svc.emptyDoc(), EMPTY);
  });

  it('keeps a known format, falls back otherwise, and always writes schemaVersion 1', () => {
    for (const f of Object.keys(SPEC.formats)) assert.equal(svc.sanitizeDoc({ format: f }).format, f);
    for (const f of ['A4-portrait', 'a3', '', 5, null, 'constructor', '__proto__', 'hasOwnProperty']) {
      assert.equal(svc.sanitizeDoc({ format: f }).format, 'a4-portrait', String(f));
    }
    assert.equal(svc.sanitizeDoc({ schemaVersion: 9 }).schemaVersion, 1);
  });

  it('drops unknown top-level keys', () => {
    const out = svc.sanitizeDoc({ format: 'slide-16x9', owner: 'x', data: { gsc: 1 } });
    assert.deepStrictEqual(Object.keys(out), ['schemaVersion', 'format', 'theme', 'pages']);
  });

  it('never mutates its input', () => {
    const input = docWith([{ id: 'bad id', type: 'kpi', x: -5, w: 9999, props: { metric: 'nope', extra: 1 }, locked: 'yes' }], {
      theme: { accent: '#abcdef' },
    });
    const copy = JSON.parse(JSON.stringify(input));
    svc.sanitizeDoc(input);
    assert.deepStrictEqual(input, copy);
  });

  it('output arrays are fresh copies: mutating them never corrupts the spec defaults', () => {
    const out = svc.sanitizeDoc(docWith([{ type: 'scorecard' }, { type: 'highlights', props: { kinds: 'x' } }]));
    out.pages[0].blocks[0].props.metrics.push('content.total');
    out.pages[0].blocks[1].props.kinds.length = 0;
    assert.deepStrictEqual(SPEC.widgets.scorecard.props.metrics.default, ['gsc.clicks', 'gsc.impressions', 'gsc.ctr', 'gsc.position']);
    assert.deepStrictEqual(SPEC.widgets.highlights.props.kinds.default, ['win', 'competitor', 'absence']);
    const again = svc.sanitizeDoc(docWith([{ type: 'scorecard' }]));
    assert.equal(again.pages[0].blocks[0].props.metrics.length, 4);
  });

  it('own __proto__ keys from JSON never reach the output or pollute prototypes', () => {
    const input = JSON.parse(
      '{"__proto__":{"format":"slide-16x9"},"pages":[{"id":"p","blocks":[{"type":"heading","props":{"__proto__":{"text":"polluted","level":"display"}}}]}]}'
    );
    const out = svc.sanitizeDoc(input);
    assert.equal(out.format, 'a4-portrait');
    assert.deepStrictEqual(out.pages[0].blocks[0].props, defaultsOf('heading'));
    assert.equal({}.text, undefined);
    assert.equal({}.format, undefined);
  });
});

// ─── Theme ───────────────────────────────────────────────────────

describe('sanitizeDoc theme', () => {
  const theme = (t) => svc.sanitizeDoc({ theme: t }).theme;

  it('uppercases a #RRGGBB accent and nulls anything else', () => {
    assert.deepStrictEqual(theme({ accent: '#abcdef' }), { accent: '#ABCDEF', font: 'geist' });
    assert.equal(theme({ accent: '#2B5BE8' }).accent, '#2B5BE8');
    for (const bad of ['#abc', 'abcdef', '#abcdeg', ' #abcdef', '#abcdef ', '#abcdef\n', '#11223344', 'accent', 0xabcdef, null, {}]) {
      assert.equal(theme({ accent: bad }).accent, null, JSON.stringify(bad));
    }
  });

  it('keeps a known font, else the default', () => {
    for (const f of SPEC.fonts) assert.equal(theme({ font: f }).font, f);
    for (const f of ['Geist', 'arial', '', 1, null]) assert.equal(theme({ font: f }).font, 'geist');
  });

  it('a theme that is not an object (or is an array) gives the defaults', () => {
    for (const t of [null, undefined, 'serif', 7, ['#123456', 'serif']]) {
      assert.deepStrictEqual(theme(t), { accent: null, font: 'geist' });
    }
  });
});

// ─── Pages and ids ───────────────────────────────────────────────

describe('sanitizeDoc pages and ids', () => {
  it('skips non-object pages; fallback ids count KEPT pages', () => {
    const out = svc.sanitizeDoc({ pages: [null, {}, 3, [], { name: 'B' }, 'x', {}] });
    assert.deepStrictEqual(out.pages.map((p) => p.id), ['p1', 'p2', 'p3']);
    assert.deepStrictEqual(out.pages.map((p) => p.name), ['', 'B', '']);
  });

  it('zero usable pages gives one empty page p1', () => {
    for (const pages of [[], [null, 1], 'pages', { 0: {} }]) {
      assert.deepStrictEqual(svc.sanitizeDoc({ pages }).pages, [{ id: 'p1', name: '', background: 'white', blocks: [] }]);
    }
  });

  it('ids: valid and unique kept; else the index fallback; collisions get _2, _3', () => {
    const ids = (pages) => svc.sanitizeDoc({ pages }).pages.map((p) => p.id);
    assert.deepStrictEqual(ids([{ id: 'cover' }, { id: 'a-b_C9' }]), ['cover', 'a-b_C9']);
    assert.deepStrictEqual(ids([{ id: 'x' }, { id: 'x' }]), ['x', 'p2']);
    assert.deepStrictEqual(ids([{ id: 'p2' }, { id: 'p2' }]), ['p2', 'p2_2']);
    assert.deepStrictEqual(ids([{ id: 'p3' }, { id: 'p3_2' }, {}]), ['p3', 'p3_2', 'p3_3']);
    assert.deepStrictEqual(ids([{ id: 'y'.repeat(40) }, { id: 'y'.repeat(41) }]), ['y'.repeat(40), 'p2']);
    assert.deepStrictEqual(ids([{ id: 'has space' }, { id: '' }, { id: 5 }, { id: 'é' }, { id: 'a.b' }]), ['p1', 'p2', 'p3', 'p4', 'p5']);
  });

  it('_uniqueId suffixes the FALLBACK, not the candidate', () => {
    const used = new Set(['a', 'f', 'f_2']);
    assert.equal(svc._uniqueId('a', 'f', used), 'f_3');
    assert.equal(svc._uniqueId('ok', 'f', used), 'ok');
    assert.ok(used.has('f_3') && used.has('ok'));
  });

  it('page name sliced to pageNameMax; background a color value else white', () => {
    const out = svc.sanitizeDoc({
      pages: [
        { name: 'n'.repeat(SPEC.limits.pageNameMax + 9), background: '#abcdef' },
        { name: 9, background: 'accent-soft' },
        { name: null, background: 'red' },
        { background: '#ABCDEFF' },
      ],
    });
    assert.equal(out.pages[0].name.length, SPEC.limits.pageNameMax);
    assert.equal(out.pages[0].background, '#abcdef', 'hex backgrounds keep their case');
    assert.equal(out.pages[1].name, '');
    assert.equal(out.pages[1].background, 'accent-soft');
    assert.equal(out.pages[2].background, 'white');
    assert.equal(out.pages[3].background, 'white');
  });

  it('block ids: unique across the doc, fallback b<page>_<kept+1>, separate from page ids', () => {
    const out = svc.sanitizeDoc({
      pages: [
        null,
        { id: 'one', blocks: [{ type: 'text' }, { type: 'nope' }, { id: 'one', type: 'text' }, { id: 'bad id', type: 'text' }] },
        { id: 'two', blocks: [{ id: 'one', type: 'divider' }, { id: 'b2_1', type: 'divider' }] },
      ],
    });
    assert.deepStrictEqual(out.pages[0].blocks.map((b) => b.id), ['b1_1', 'one', 'b1_3']);
    // 'one' is taken -> fallback b2_1; then the explicit 'b2_1' collides -> fallback b2_2
    assert.deepStrictEqual(out.pages[1].blocks.map((b) => b.id), ['b2_1', 'b2_2']);
  });
});

// ─── Blocks ──────────────────────────────────────────────────────

describe('sanitizeDoc blocks', () => {
  it('drops unknown, missing and prototype-named widget types and non-object blocks', () => {
    const out = svc.sanitizeDoc(
      docWith([
        { type: 'chart' }, { type: 'Heading' }, { type: 'constructor' }, { type: '__proto__' },
        { type: 'toString' }, {}, null, 5, 'heading', [{ type: 'heading' }], { type: 'heading', id: 'kept' },
      ])
    );
    assert.deepStrictEqual(out.pages[0].blocks.map((b) => b.id), ['kept']);
  });

  it('keeps exactly id, type, x, y, w, h, props (+ locked when true), in that order', () => {
    const out = svc.sanitizeDoc(docWith([{ id: 'k', type: 'shape', z: 3, rotate: 9, style: {}, locked: true, props: { fill: 'ink' } }]));
    assert.deepStrictEqual(Object.keys(out.pages[0].blocks[0]), ['id', 'type', 'x', 'y', 'w', 'h', 'props', 'locked']);
  });

  it('locked only when === true (key omitted otherwise)', () => {
    const out = svc.sanitizeDoc(
      docWith([true, 'true', 1, false, null, undefined].map((locked, i) => ({ id: `l${i}`, type: 'shape', locked })))
    );
    const blocks = out.pages[0].blocks;
    assert.equal(blocks[0].locked, true);
    for (const b of blocks.slice(1)) assert.ok(!('locked' in b), b.id);
  });

  it('every type gets exactly its spec props with defaults when none are given', () => {
    const out = svc.sanitizeDoc(docWith(Object.keys(SPEC.widgets).map((type) => ({ type }))));
    assert.equal(out.pages[0].blocks.length, Object.keys(SPEC.widgets).length);
    for (const b of out.pages[0].blocks) {
      assert.deepStrictEqual(b.props, defaultsOf(b.type), b.type);
      assert.deepStrictEqual({ x: b.x, y: b.y, w: b.w, h: b.h }, { x: 0, y: 0, w: SPEC.widgets[b.type].defaultW, h: SPEC.widgets[b.type].defaultH }, b.type);
    }
  });

  it('props that are not a plain object fall back to every default; unknown keys are dropped', () => {
    for (const props of [null, 'x', 7, ['Section title']]) assert.deepStrictEqual(propsOf('heading', props), defaultsOf('heading'));
    assert.deepStrictEqual(propsOf('heading', { text: 'T', bogus: 1, constructor: 'c', toString: 's' }), { ...defaultsOf('heading'), text: 'T' });
  });
});

// ─── Geometry ────────────────────────────────────────────────────

describe('sanitizeDoc geometry (clampBox)', () => {
  const box = (type, b, format = 'a4-portrait') => {
    const out = svc.sanitizeDoc({ format, pages: [{ blocks: [{ type, ...b }] }] }).pages[0].blocks[0];
    return { x: out.x, y: out.y, w: out.w, h: out.h };
  };

  it('missing or non-finite values take the defaults (0,0,defaultW,defaultH)', () => {
    const def = { x: 0, y: 0, w: SPEC.widgets.kpi.defaultW, h: SPEC.widgets.kpi.defaultH };
    assert.deepStrictEqual(box('kpi', {}), def);
    assert.deepStrictEqual(box('kpi', { x: '5', y: null, w: NaN, h: Infinity }), def);
    assert.deepStrictEqual(box('kpi', { x: -Infinity, y: true, w: [], h: {} }), def);
  });

  it('rounds with Math.round (half up, -2.5 -> -2) before clamping', () => {
    assert.deepStrictEqual(box('shape', { x: 10.5, y: 0.49, w: 200.5, h: 99.5 }), { x: 11, y: 0, w: 201, h: 100 });
    assert.deepStrictEqual(box('shape', { x: -0.5, y: -2.5, w: 8.4, h: 8.5 }), { x: 0, y: 0, w: 8, h: 9 });
    assert.ok(Object.is(box('shape', { x: -0.4 }).x, 0), 'never -0');
  });

  it('clamps w and h to [min, page], then x and y so the box stays on the page', () => {
    const { width: W, height: H } = SPEC.formats['slide-16x9'];
    assert.deepStrictEqual(box('barChart', { x: 1200, y: 700, w: 400, h: 300 }, 'slide-16x9'), { x: W - 400, y: H - 300, w: 400, h: 300 });
    assert.deepStrictEqual(box('barChart', { x: -9, y: -9, w: 1e308, h: 1e308 }, 'slide-16x9'), { x: 0, y: 0, w: W, h: H });
    assert.deepStrictEqual(box('barChart', { w: -50, h: 1 }, 'slide-16x9'), { x: 0, y: 0, w: SPEC.widgets.barChart.minW, h: SPEC.widgets.barChart.minH });
    assert.deepStrictEqual(box('shape', { x: 794, y: 1123, w: 8, h: 8 }), { x: 786, y: 1115, w: 8, h: 8 });
  });

  it('clampBox and pageSize are exported with the same semantics', () => {
    assert.deepStrictEqual(svc.clampBox('heading', { x: 900, y: 0, w: 480, h: 48 }, 'a4-portrait'), { x: 314, y: 0, w: 480, h: 48 });
    assert.deepStrictEqual(svc.pageSize('a4-landscape'), { width: 1123, height: 794 });
    assert.deepStrictEqual(svc.pageSize('nope'), { width: 794, height: 1123 });
  });
});

// ─── Props by kind ───────────────────────────────────────────────

describe('sanitizeDoc props by kind', () => {
  it('string / text: strings sliced at max (empty string kept), else default', () => {
    assert.equal(propsOf('heading', { text: 'x'.repeat(250) }).text.length, 200);
    assert.equal(propsOf('heading', { text: '' }).text, '');
    assert.equal(propsOf('heading', { text: 3 }).text, 'Section title');
    assert.equal(propsOf('text', { text: 'y'.repeat(5000) }).text.length, 4000);
    assert.equal(propsOf('text', { text: '  spaced\n' }).text, '  spaced\n', 'text is not trimmed');
    assert.equal(propsOf('kpi', { label: null }).label, '');
  });

  it('enum: exact member only, else default', () => {
    assert.equal(propsOf('heading', { level: 'display' }).level, 'display');
    assert.equal(propsOf('heading', { level: 'H1' }).level, 'h2');
    assert.equal(propsOf('table', { dataset: 'ai.sources' }).dataset, 'ai.sources');
    assert.equal(propsOf('table', { dataset: ['ai.sources'] }).dataset, 'gsc.topQueries');
    // lineChart.series has its OWN values list (not the metric catalog)
    assert.equal(propsOf('lineChart', { series: 'ai.prompts' }).series, 'ai.visibility');
    assert.equal(propsOf('lineChart', { series: 'gsc.position' }).series, 'gsc.position');
  });

  it('enum valuesFrom "metrics": every metric key, nothing else', () => {
    for (const m of SPEC.metrics) assert.equal(propsOf('kpi', { metric: m }).metric, m);
    for (const bad of ['gsc.Clicks', 'ai.engineVisibility', '', null]) assert.equal(propsOf('kpi', { metric: bad }).metric, 'gsc.clicks');
  });

  it('bool: real booleans only', () => {
    assert.equal(propsOf('kpi', { showDelta: false }).showDelta, false);
    for (const bad of ['false', 0, 1, null]) assert.equal(propsOf('kpi', { showDelta: bad }).showDelta, true);
  });

  it('int: Math.round then clamp to [min, max]; non-finite or non-number -> default', () => {
    assert.equal(propsOf('shape', { radius: 3.5 }).radius, 4);
    assert.equal(propsOf('shape', { radius: -7 }).radius, 0);
    assert.equal(propsOf('shape', { radius: 9999 }).radius, 400);
    assert.equal(propsOf('shape', { opacity: 100.4 }).opacity, 100);
    assert.ok(Object.is(propsOf('shape', { opacity: -0.4 }).opacity, 0), 'never -0');
    assert.equal(propsOf('divider', { thickness: 0 }).thickness, 1);
    for (const bad of ['5', null, NaN, Infinity, -Infinity, true]) assert.equal(propsOf('shape', { radius: bad }).radius, 12, String(bad));
  });

  it('color: tokens and #RRGGBB (case kept), else default', () => {
    for (const c of ['accent', 'accent-soft', 'ink', 'muted', 'line', 'subtle', 'white', 'transparent', '#abcdef', '#ABCDEF']) {
      assert.equal(propsOf('heading', { color: c }).color, c);
    }
    for (const bad of ['Accent', '#abc', 'red', 'rgb(0,0,0)', ' ink', 7]) assert.equal(propsOf('heading', { color: bad }).color, 'ink', String(bad));
  });

  it('url: trimmed; "" stays ""; only https:// (case-sensitive); at most max chars after trimming', () => {
    const url = (u) => propsOf('image', { source: 'url', url: u }).url;
    assert.equal(url('  https://cdn.example.com/a.png \n'), 'https://cdn.example.com/a.png');
    assert.equal(url('   '), '');
    for (const bad of ['http://x.com/a.png', 'HTTPS://X.COM', 'javascript:alert(1)', 'data:image/png;base64,AA', '//x.com/a.png', 5, null]) {
      assert.equal(url(bad), '', String(bad));
    }
    const max = SPEC.widgets.image.props.url.max;
    const atMax = `https://x.io/${'a'.repeat(max - 'https://x.io/'.length)}`;
    assert.equal(url(atMax), atMax);
    assert.equal(url(` ${atMax} `), atMax, 'length is checked after trimming');
    assert.equal(url(`${atMax}a`), '');
  });

  it('enumArray: dedupe (first wins), drop unknown, cap at max, then below min -> default copy', () => {
    const metrics = (m) => propsOf('scorecard', { metrics: m }).metrics;
    assert.deepStrictEqual(metrics(['ai.visibility', 'gsc.clicks', 'ai.visibility', 'bogus', 3]), ['ai.visibility', 'gsc.clicks']);
    assert.deepStrictEqual(metrics(SPEC.metrics), SPEC.metrics.slice(0, 6));
    assert.deepStrictEqual(metrics([]), ['gsc.clicks', 'gsc.impressions', 'gsc.ctr', 'gsc.position']);
    assert.deepStrictEqual(metrics('gsc.clicks'), ['gsc.clicks', 'gsc.impressions', 'gsc.ctr', 'gsc.position']);
    // dedupe happens BEFORE the cap: 7 entries with a duplicate still fill 6 distinct slots
    assert.deepStrictEqual(
      metrics(['gsc.clicks', 'gsc.clicks', 'gsc.impressions', 'gsc.ctr', 'gsc.position', 'ai.visibility', 'ai.scans']),
      ['gsc.clicks', 'gsc.impressions', 'gsc.ctr', 'gsc.position', 'ai.visibility', 'ai.scans']
    );
    // table.columns has min 0: an empty or all-unknown list stays empty
    assert.deepStrictEqual(propsOf('table', { columns: [] }).columns, []);
    assert.deepStrictEqual(propsOf('table', { columns: ['nope'] }).columns, []);
    assert.equal(propsOf('table', { columns: SPEC.widgets.table.props.columns.values }).columns.length, 8);
    assert.deepStrictEqual(propsOf('nextSteps', { include: ['seo', 'ai', 'seo'] }).include, ['seo', 'ai']);
    assert.deepStrictEqual(propsOf('highlights', { kinds: ['loss'] }).kinds, ['win', 'competitor', 'absence']);
  });

  it('sanitizeProp handles each kind directly', () => {
    assert.equal(svc.sanitizeProp({ kind: 'string', max: 3, default: 'd' }, 'abcdef'), 'abc');
    assert.equal(svc.sanitizeProp({ kind: 'enum', valuesFrom: 'metrics', default: 'gsc.clicks' }, 'ai.scans'), 'ai.scans');
    assert.deepStrictEqual(svc.sanitizeProp({ kind: 'enumArray', valuesFrom: 'metrics', min: 2, max: 3, default: ['gsc.ctr'] }, ['ai.scans']), ['gsc.ctr']);
    assert.equal(svc.sanitizeProp({ kind: 'mystery', default: 1 }, 1), undefined);
  });
});

// ─── Caps ────────────────────────────────────────────────────────

describe('sanitizeDoc caps', () => {
  const { maxPages, maxBlocksPerPage, maxBlocksTotal } = SPEC.limits;

  it(`keeps the first ${maxPages} usable pages`, () => {
    const out = svc.sanitizeDoc({ pages: Array.from({ length: maxPages + 5 }, (_, i) => ({ name: `P${i}` })) });
    assert.equal(out.pages.length, maxPages);
    assert.equal(out.pages[maxPages - 1].name, `P${maxPages - 1}`);
  });

  it(`keeps the first ${maxBlocksPerPage} KEPT blocks of a page (invalid entries do not count)`, () => {
    const blocks = [
      ...Array.from({ length: maxBlocksPerPage - 1 }, () => ({ type: 'divider' })),
      { type: 'nope' },
      null,
      { type: 'divider', id: 'last' },
      { type: 'divider', id: 'over' },
    ];
    const kept = svc.sanitizeDoc(docWith(blocks)).pages[0].blocks;
    assert.equal(kept.length, maxBlocksPerPage);
    assert.equal(kept[kept.length - 1].id, 'last');
  });

  it(`stops at ${maxBlocksTotal} blocks overall; later pages are kept, empty`, () => {
    const pages = Array.from({ length: 9 }, () => ({ blocks: Array.from({ length: maxBlocksPerPage }, () => ({ type: 'divider' })) }));
    const out = svc.sanitizeDoc({ pages });
    const counts = out.pages.map((p) => p.blocks.length);
    assert.equal(counts.reduce((a, b) => a + b, 0), maxBlocksTotal);
    assert.deepStrictEqual(counts, [80, 80, 80, 80, 80, 80, 80, 40, 0]);
  });
});

// ─── Size + serialization ────────────────────────────────────────

describe('docTooLarge and serializeDesign', () => {
  it(`docTooLarge is JSON length > ${SPEC.limits.maxDocBytes}`, () => {
    // {"pad":"<n chars>"} is n + 10 characters of JSON.
    const max = SPEC.limits.maxDocBytes;
    assert.equal(svc.docTooLarge({ pad: 'x'.repeat(max - 10) }), false, 'exactly at the limit');
    assert.equal(svc.docTooLarge({ pad: 'x'.repeat(max - 9) }), true, 'one over');
    // A maximal legal doc can exceed it: 600 text blocks of 4000 characters.
    const huge = svc.sanitizeDoc({
      pages: Array.from({ length: 8 }, () => ({ blocks: Array.from({ length: 80 }, () => ({ type: 'text', props: { text: 'y'.repeat(4000) } })) })),
    });
    assert.equal(svc.docTooLarge(huge), true);
    assert.equal(svc.docTooLarge(svc.emptyDoc()), false);
  });

  it('serializeDesign: summary without doc, full design with a re-sanitized doc', () => {
    const _id = '64b7f0c2a1b2c3d4e5f60718';
    const stored = {
      _id, name: 'Monthly', templateKey: 'seo-monthly', isDefault: true, version: 4,
      createdAt: new Date('2026-12-01T00:00:00Z'), updatedAt: new Date('2026-12-02T00:00:00Z'),
      doc: { format: 'slide-16x9', theme: { accent: '#abcdef' }, pages: [{ id: 'a' }, { id: 'b' }, 7], secret: 1 },
      createdBy: 'u1', workspaceId: 'w1',
    };
    const summary = svc.serializeDesign(stored);
    assert.deepStrictEqual(summary, {
      id: _id, name: 'Monthly', templateKey: 'seo-monthly', isDefault: true, format: 'slide-16x9',
      pageCount: 2, version: 4, createdAt: stored.createdAt, updatedAt: stored.updatedAt,
      orgTemplate: null,
    });
    const full = svc.serializeDesign(stored, { withDoc: true });
    assert.deepStrictEqual(full.doc, svc.sanitizeDoc(stored.doc));
    assert.equal(full.doc.theme.accent, '#ABCDEF');
    assert.equal(full.pageCount, 2);
    assert.ok(!('createdBy' in full) && !('workspaceId' in full));
    // A broken stored doc still serializes as a valid one-page default doc.
    const broken = svc.serializeDesign({ _id, name: 'X', doc: 'oops' }, { withDoc: true });
    assert.equal(broken.format, 'a4-portrait');
    assert.equal(broken.pageCount, 1);
    assert.equal(svc.serializeDesign({ _id, name: 'X', doc: null }).pageCount, 1);
  });

  it('TEMPLATE_KEYS are the frontend TemplateKey values', () => {
    assert.deepStrictEqual(svc.TEMPLATE_KEYS, ['seo-monthly', 'ai-visibility', 'executive-summary', 'blank']);
  });
});
